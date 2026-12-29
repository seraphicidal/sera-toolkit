package dev.sera.toolkit.ui

import android.app.Application
import android.content.Intent
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import dev.sera.toolkit.R
import dev.sera.toolkit.SeraApplication
import dev.sera.toolkit.data.AppSelfUpdater
import dev.sera.toolkit.data.DownloadTaskRecord
import dev.sera.toolkit.data.DownloadTaskStatus
import dev.sera.toolkit.data.GitHubUpdateChecker
import dev.sera.toolkit.data.SeraApiClient
import dev.sera.toolkit.data.SeraApiException
import dev.sera.toolkit.data.ThemePreference
import dev.sera.toolkit.data.UpdateCheckResult
import dev.sera.toolkit.data.UserSettings
import dev.sera.toolkit.domain.HealthState
import dev.sera.toolkit.domain.HistoryEntry
import dev.sera.toolkit.domain.SelectionLogic
import dev.sera.toolkit.domain.ShareUrlParser
import dev.sera.toolkit.domain.TrimSummary
import dev.sera.toolkit.model.ErrorCodes
import dev.sera.toolkit.model.JobError
import dev.sera.toolkit.model.MAX_FILENAME_LENGTH
import dev.sera.toolkit.model.MediaKind
import dev.sera.toolkit.model.PackagingMode
import dev.sera.toolkit.model.ServiceInfo
import dev.sera.toolkit.model.SubtitleFormat
import dev.sera.toolkit.worker.DownloadCoordinator
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import java.util.concurrent.atomic.AtomicBoolean

class MainViewModel internal constructor(
    application: Application,
    private val preferences: MainViewModelPreferences,
    private val apiClient: SeraApiClient,
    private val downloadCoordinator: DownloadCoordinator,
    private val updateCheckerProvider: () -> GitHubUpdateChecker,
    private val stringProvider: (Int, Array<out Any>) -> String,
    private val appSelfUpdaterProvider: () -> AppSelfUpdater = {
        AppSelfUpdater(apiClient.httpClient)
    },
    private val autoCheckUpdates: Boolean = false,
) : AndroidViewModel(application) {
    constructor(application: Application) : this(application as SeraApplication)

    private constructor(app: SeraApplication) : this(
        application = app,
        preferences = SeraMainViewModelPreferences(app.preferences),
        apiClient = app.apiClient,
        downloadCoordinator = app.downloadCoordinator,
        updateCheckerProvider = { app.updateChecker },
        stringProvider = { resId, args ->
            if (args.isEmpty()) app.getString(resId) else app.getString(resId, *args)
        },
        appSelfUpdaterProvider = { app.appSelfUpdater },
        autoCheckUpdates = true,
    )

    private fun resolveString(resId: Int, vararg args: Any): String = stringProvider(resId, args)

    val loadedSettings: StateFlow<UserSettings?> = preferences.settings.stateIn(
        scope = viewModelScope,
        started = SharingStarted.Eagerly,
        initialValue = null,
    )

    val settings: StateFlow<UserSettings> = preferences.settings.stateIn(
        scope = viewModelScope,
        started = SharingStarted.Eagerly,
        initialValue = UserSettings(),
    )

    private var pendingDownloadAction: PendingMainDownloadAction? = null
    private val enqueuingSelection = AtomicBoolean(false)
    private val enqueuingBatch = AtomicBoolean(false)

    fun setPendingDownloadAction(action: PendingMainDownloadAction?) {
        pendingDownloadAction = action
    }

    fun consumePendingDownloadAction(): PendingMainDownloadAction? {
        val current = pendingDownloadAction
        pendingDownloadAction = null
        return current
    }

    val tasks: StateFlow<List<DownloadTaskRecord>> = downloadCoordinator.tasks.stateIn(
        scope = viewModelScope,
        started = SharingStarted.WhileSubscribed(5_000),
        initialValue = emptyList(),
    )

    val activeDownloadCount: StateFlow<Int> = tasks
        .map { list ->
            list.count {
                it.status == DownloadTaskStatus.RUNNING || it.status == DownloadTaskStatus.QUEUED
            }
        }
        .distinctUntilChanged()
        .stateIn(
            scope = viewModelScope,
            started = SharingStarted.WhileSubscribed(5_000),
            initialValue = 0,
        )

    val history: StateFlow<List<HistoryEntry>> = preferences.history.stateIn(
        scope = viewModelScope,
        started = SharingStarted.WhileSubscribed(5_000),
        initialValue = emptyList(),
    )

    private val _homeState = MutableStateFlow(HomeUiState())
    val homeState: StateFlow<HomeUiState> = _homeState.asStateFlow()

    private val _snackbarEvents = MutableSharedFlow<SnackbarEvent>(extraBufferCapacity = 8)
    val snackbarEvents: SharedFlow<SnackbarEvent> = _snackbarEvents.asSharedFlow()

    private val serverStatusController = ServerStatusController(
        scope = viewModelScope,
        preferences = preferences,
        apiClient = apiClient,
        resolveString = stringProvider,
        emitSnackbar = ::emitSnackbar,
        onMaxItemsLoaded = ::clampSelectionToLimit,
    )

    private val appUpdateController = AppUpdateController(
        application = application,
        scope = viewModelScope,
        preferences = preferences,
        updateCheckerProvider = updateCheckerProvider,
        appSelfUpdaterProvider = appSelfUpdaterProvider,
        resolveString = stringProvider,
        emitSnackbar = ::emitSnackbar,
    )

    val healthState: StateFlow<HealthState> = serverStatusController.healthState
    val serviceInfo: StateFlow<ServiceInfo?> = serverStatusController.serviceInfo
    val connectionTestState: StateFlow<ConnectionTestState> = serverStatusController.connectionTestState
    val updateCheckState: StateFlow<UpdateCheckState> = appUpdateController.updateCheckState
    val updateInstallState: StateFlow<AppUpdateInstallState> = appUpdateController.updateInstallState
    val dismissedUpdateTag: StateFlow<String?> = appUpdateController.dismissedUpdateTag

    private var analyzeJob: Job? = null
    private val prefetchJobs = mutableListOf<Job>()

    val maxItemsPerJob: Int
        get() = serverStatusController.maxItemsPerJob

    init {
        viewModelScope.launch {
            var initialized = false
            preferences.settings
                .map { it.serverUrl }
                .distinctUntilChanged()
                .collect { serverUrl ->
                    if (initialized) {
                        analyzeJob?.cancel()
                        cancelPrefetches()
                        apiClient.invalidateServiceInfoCache()
                        apiClient.invalidateResolveCache()
                        _homeState.update { state ->
                            HomeUiState(urlInput = state.urlInput)
                        }
                    }
                    initialized = true
                    serverStatusController.resetStatus()
                    serverStatusController.refreshServerStatus(serverUrl)
                }
        }

        appUpdateController.observeInstallEvents()

        if (autoCheckUpdates) {
            appUpdateController.checkForUpdates(silent = true)
        }
    }

    private fun cancelPrefetches() {
        prefetchJobs.forEach { it.cancel() }
        prefetchJobs.clear()
    }

    private fun scheduleBatchPrefetch(serverUrl: String, urls: List<String>, skipUrl: String? = null) {
        cancelPrefetches()
        val targets = urls
            .asSequence()
            .filter { it != skipUrl }
            .distinct()
            .take(MAX_BATCH_PREFETCH_COUNT)
            .toList()
        for (target in targets) {
            apiClient.prefetchMedia(serverUrl, target, viewModelScope)?.let { prefetchJobs.add(it) }
        }
    }

    fun refreshServerStatus(serverUrl: String? = null, manual: Boolean = false) {
        serverStatusController.refreshServerStatus(serverUrl, manual)
    }

    private fun clampSelectionToLimit(limit: Int) {
        val clampedLimit = limit.coerceIn(1, 200)
        _homeState.update { state ->
            val info = state.mediaInfo ?: return@update state
            if (state.selectedIds.size <= clampedLimit) return@update state
            val clamped = LinkedHashSet<String>()
            for (item in info.items) {
                if (item.id in state.selectedIds) {
                    clamped.add(item.id)
                    if (clamped.size >= clampedLimit) break
                }
            }
            state.copy(selectedIds = clamped)
        }
    }

    fun updateUrlInput(value: String) {
        _homeState.update { state ->
            if (state.mediaInfo != null || state.error != null || state.analyzing) {
                analyzeJob?.cancel()
                cancelPrefetches()
                HomeUiState(urlInput = value)
            } else {
                state.copy(urlInput = value, batchUrls = if (value.isBlank()) emptyList() else state.batchUrls)
            }
        }
    }

    fun pasteUrl(rawClipboard: String?) {
        val trimmed = rawClipboard?.trim().orEmpty()
        if (trimmed.isEmpty()) {
            emitSnackbar(resolveString(R.string.home_clipboard_empty))
            return
        }
        val urls = ShareUrlParser.extractCleanUrls(listOf(trimmed))
        if (urls.size > 1) {
            _homeState.update {
                HomeUiState(
                    urlInput = urls.first(),
                    batchUrls = urls,
                )
            }
            analyzeUrl(urls.first(), keepBatch = urls)
        } else {
            val chosen = urls.firstOrNull() ?: trimmed
            _homeState.update { HomeUiState(urlInput = chosen) }
            if (urls.size == 1) {
                analyzeUrl(chosen)
            }
        }
    }

    fun clearHome() {
        analyzeJob?.cancel()
        cancelPrefetches()
        _homeState.value = HomeUiState()
    }

    fun dismissError() {
        _homeState.update { it.copy(error = null) }
    }

    fun analyzeCurrentUrl() {
        val raw = _homeState.value.urlInput
        val urls = ShareUrlParser.extractCleanUrls(listOf(raw))
        if (urls.isEmpty()) {
            _homeState.update {
                it.copy(
                    error = JobError(
                        code = ErrorCodes.INVALID_URL,
                        message = resolveString(R.string.home_no_url_entered),
                        retryable = false,
                    ),
                )
            }
            return
        }
        if (urls.size > 1) {
            analyzeUrl(urls.first(), keepBatch = urls)
        } else {
            analyzeUrl(urls.first())
        }
    }

    private fun analyzeUrl(cleanUrl: String, keepBatch: List<String> = emptyList()) {
        analyzeJob?.cancel()
        cancelPrefetches()
        _homeState.value = HomeUiState(
            urlInput = cleanUrl,
            analyzing = true,
            analyzedUrl = cleanUrl,
            batchUrls = keepBatch,
        )
        analyzeJob = viewModelScope.launch {
            val currentSettings = preferences.settings.first()
            val serverUrl = currentSettings.serverUrl
            if (keepBatch.size > 1) {
                scheduleBatchPrefetch(serverUrl, keepBatch, skipUrl = cleanUrl)
            }
            try {
                val resolved = apiClient.resolveMedia(serverUrl, cleanUrl)
                val limit = maxItemsPerJob
                val selectedIds = SelectionLogic.selectItemsUpToMax(resolved.items, limit)
                val available = SelectionLogic.availableKinds(resolved, selectedIds)
                val preferred = currentSettings.preferredKind
                val startingKind = if (preferred != null && preferred in available) {
                    preferred
                } else {
                    SelectionLogic.initialKind(resolved)
                }
                val startingLabel = SelectionLogic.preferredLabelForKind(resolved, startingKind, selectedIds)
                _homeState.update {
                    it.copy(
                        analyzing = false,
                        analyzedUrl = cleanUrl,
                        mediaInfo = resolved,
                        selectedIds = selectedIds,
                        selectedKind = startingKind,
                        selectedLabel = startingLabel,
                        error = null,
                    )
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: SeraApiException) {
                _homeState.update {
                    it.copy(
                        analyzing = false,
                        error = e.apiError,
                    )
                }
            } catch (_: Exception) {
                _homeState.update {
                    it.copy(
                        analyzing = false,
                        error = JobError(
                            code = ErrorCodes.INTERNAL,
                            message = "Could not analyze this link.",
                            retryable = true,
                        ),
                    )
                }
            }
        }
    }

    fun selectKind(kind: MediaKind) {
        _homeState.update { state ->
            val info = state.mediaInfo ?: return@update state
            val label = SelectionLogic.preferredLabelForKind(info, kind, state.selectedIds)
            state.copy(
                selectedKind = kind,
                selectedLabel = label,
            )
        }
    }

    fun selectLabel(label: String) {
        _homeState.update { it.copy(selectedLabel = label) }
    }

    fun toggleItem(itemId: String) {
        val limit = maxItemsPerJob
        _homeState.update { state ->
            val next = LinkedHashSet(state.selectedIds)
            if (itemId in next) {
                next.remove(itemId)
            } else if (next.size < limit) {
                next.add(itemId)
            }
            updateSelectedIds(state, next)
        }
    }

    fun selectItems(ids: Set<String>) {
        _homeState.update { state -> updateSelectedIds(state, ids) }
    }

    private fun updateSelectedIds(state: HomeUiState, nextIds: Set<String>): HomeUiState {
        val prevSingleId = state.singleItem?.id
        val updated = state.copy(selectedIds = nextIds)
        val nextSingleId = updated.singleItem?.id
        return if (prevSingleId != nextSingleId) {
            updated.copy(
                trimStart = "",
                trimEnd = "",
                subtitleTrack = "",
                subtitlesOnly = false,
            )
        } else {
            updated
        }
    }

    fun updatePackaging(packaging: PackagingMode) {
        _homeState.update { it.copy(packaging = packaging) }
    }

    fun updateFilename(filename: String) {
        _homeState.update { it.copy(filename = filename.take(MAX_FILENAME_LENGTH)) }
    }

    fun toggleAdvanced() {
        _homeState.update { it.copy(showAdvanced = !it.showAdvanced) }
    }

    fun updateTrimStart(value: String) {
        _homeState.update { state ->
            if (value.isNotBlank()) {
                state.copy(trimStart = value, subtitleTrack = "", subtitlesOnly = false)
            } else {
                state.copy(trimStart = value)
            }
        }
    }

    fun updateTrimEnd(value: String) {
        _homeState.update { state ->
            if (value.isNotBlank()) {
                state.copy(trimEnd = value, subtitleTrack = "", subtitlesOnly = false)
            } else {
                state.copy(trimEnd = value)
            }
        }
    }

    fun updateSubtitleTrack(value: String) {
        _homeState.update { state ->
            state.copy(
                subtitleTrack = value,
                subtitlesOnly = if (value.isEmpty()) false else state.subtitlesOnly,
                trimStart = if (value.isNotEmpty()) "" else state.trimStart,
                trimEnd = if (value.isNotEmpty()) "" else state.trimEnd,
            )
        }
    }

    fun updateSubtitleFormat(format: SubtitleFormat) {
        _homeState.update { state ->
            state.copy(
                subtitleFormat = format,
                subtitlesOnly = if (format == SubtitleFormat.EMBED) false else state.subtitlesOnly,
            )
        }
    }

    fun updateSubtitlesOnly(only: Boolean) {
        _homeState.update { it.copy(subtitlesOnly = only) }
    }

    fun enqueueCurrentSelection() {
        val state = _homeState.value
        val info = state.mediaInfo ?: return
        val selection = state.selection
        if (selection == null || selection.optionIds.isEmpty()) {
            _homeState.update {
                it.copy(
                    error = JobError(
                        code = ErrorCodes.VALIDATION_ERROR,
                        message = resolveString(R.string.picker_select_at_least_one),
                        retryable = false,
                    ),
                )
            }
            return
        }
        val trim = state.effectiveTrimSummary
        if (trim is TrimSummary.Invalid) {
            _homeState.update {
                it.copy(
                    showAdvanced = true,
                    error = JobError(
                        code = ErrorCodes.VALIDATION_ERROR,
                        message = trim.message,
                        retryable = false,
                    ),
                )
            }
            return
        }

        val selectedIndices = info.items
            .filter { it.id in state.selectedIds }
            .map { it.index }
        val cleanSourceUrl = state.analyzedUrl ?: ShareUrlParser.stripTrackingParams(info.url)

        if (!enqueuingSelection.compareAndSet(false, true)) return
        viewModelScope.launch {
            try {
                downloadCoordinator.enqueueResolved(
                    sourceUrl = cleanSourceUrl,
                    info = info,
                    optionIds = selection.optionIds,
                    selectedItemIndices = selectedIndices,
                    selectedKind = state.effectiveKind,
                    selectedQualityLabel = state.effectiveLabel,
                    packaging = state.packaging,
                    filename = state.filename,
                    trim = (trim as? TrimSummary.Valid)?.request,
                    subtitles = state.effectiveSubtitlesRequest,
                    maxItemsPerJob = maxItemsPerJob,
                )
                emitSnackbar(resolveString(R.string.home_download_started), openDownloadsAction = true)
            } finally {
                enqueuingSelection.set(false)
            }
        }
    }

    fun enqueueBatchUrls() {
        val urls = _homeState.value.batchUrls
        if (urls.isEmpty()) return
        if (!enqueuingBatch.compareAndSet(false, true)) return
        _homeState.update { it.copy(batchUrls = emptyList()) }
        viewModelScope.launch {
            try {
                val currentSettings = preferences.settings.first()
                scheduleBatchPrefetch(currentSettings.serverUrl, urls)
                downloadCoordinator.enqueueQuickUrls(
                    urls = urls,
                    preferredKind = currentSettings.preferredKind,
                    maxItemsPerJob = maxItemsPerJob,
                )
                emitSnackbar(
                    resolveString(R.string.home_batch_queued, urls.size),
                    openDownloadsAction = true,
                )
            } finally {
                enqueuingBatch.set(false)
            }
        }
    }

    fun cancelDownload(taskId: String) {
        viewModelScope.launch {
            downloadCoordinator.cancelTask(taskId)
        }
    }

    fun retryDownload(taskId: String) {
        viewModelScope.launch {
            downloadCoordinator.retryTask(taskId)
        }
    }

    fun removeFailedTask(taskId: String) {
        viewModelScope.launch {
            downloadCoordinator.removeTask(taskId)
        }
    }

    fun removeHistoryEntry(jobId: String) {
        viewModelScope.launch {
            preferences.removeHistoryEntry(jobId)
        }
    }

    fun clearHistory() {
        viewModelScope.launch {
            preferences.clearHistory()
            downloadCoordinator.clearFailedTasks()
        }
    }

    fun saveServerUrl(rawUrl: String) = serverStatusController.saveServerUrl(rawUrl)

    fun resetServerUrl() = serverStatusController.resetServerUrl()

    fun testConnection(rawUrl: String) = serverStatusController.testConnection(rawUrl)

    fun setThemePreference(preference: ThemePreference) {
        viewModelScope.launch {
            preferences.setThemePreference(preference)
        }
    }

    fun setPreferredKind(kind: MediaKind?) {
        viewModelScope.launch {
            preferences.setPreferredKind(kind)
        }
    }

    fun setQuickDownload(enabled: Boolean) {
        viewModelScope.launch {
            preferences.setQuickDownload(enabled)
        }
    }

    fun setWifiOnly(enabled: Boolean) {
        viewModelScope.launch {
            preferences.setWifiOnly(enabled)
            downloadCoordinator.onWifiOnlyChanged(enabled)
        }
    }

    fun markNotificationsPrompted() {
        viewModelScope.launch {
            preferences.setNotificationsPrompted(true)
        }
    }

    fun checkForUpdates(silent: Boolean = false) = appUpdateController.checkForUpdates(silent)

    fun dismissUpdateBanner(tagName: String) = appUpdateController.dismissUpdateBanner(tagName)

    fun requestOrStartInAppUpdate(update: UpdateCheckResult.UpdateAvailable): Intent? =
        appUpdateController.requestOrStartInAppUpdate(update)

    fun onResumeAfterInstallPermissionCheck() = appUpdateController.onResumeAfterInstallPermissionCheck()

    fun cancelInAppUpdate() = appUpdateController.cancelInAppUpdate()

    fun emitSnackbar(message: String, openDownloadsAction: Boolean = false) {
        _snackbarEvents.tryEmit(SnackbarEvent(message, openDownloadsAction))
    }

    companion object {
        private const val MAX_BATCH_PREFETCH_COUNT = 2

        fun resolveServerUrlInput(rawUrl: String): ServerUrlResolution {
            if (rawUrl.isBlank()) return ServerUrlResolution.BlankDefault
            val normalized = SeraApiClient.parseBaseUrlOrNull(rawUrl)
            return if (normalized != null) {
                ServerUrlResolution.Valid(normalized)
            } else {
                ServerUrlResolution.Invalid(SeraApiClient.INVALID_SERVER_URL)
            }
        }
    }
}
