package dev.sera.toolkit.ui

import android.app.Application
import android.content.Intent
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import dev.sera.toolkit.BuildConfig
import dev.sera.toolkit.R
import dev.sera.toolkit.SeraApplication
import dev.sera.toolkit.data.ApkDownloadOutcome
import dev.sera.toolkit.data.AppSelfUpdater
import dev.sera.toolkit.data.AppUpdateInstallBus
import dev.sera.toolkit.data.AppUpdateInstallEvent
import dev.sera.toolkit.data.DEFAULT_SERVER_URL
import dev.sera.toolkit.data.DownloadTaskRecord
import dev.sera.toolkit.data.DownloadTaskStatus
import dev.sera.toolkit.data.GitHubUpdateChecker
import dev.sera.toolkit.data.SeraApiClient
import dev.sera.toolkit.data.SeraApiException
import dev.sera.toolkit.data.SeraPreferences
import dev.sera.toolkit.data.ThemePreference
import dev.sera.toolkit.data.UpdateCheckResult
import dev.sera.toolkit.data.UserSettings
import dev.sera.toolkit.worker.DownloadCoordinator
import dev.sera.toolkit.domain.HealthLight
import dev.sera.toolkit.domain.HealthModel
import dev.sera.toolkit.domain.HealthObservation
import dev.sera.toolkit.domain.HealthState
import dev.sera.toolkit.domain.HistoryEntry
import dev.sera.toolkit.domain.ResolvedSelection
import dev.sera.toolkit.domain.SelectionLogic
import dev.sera.toolkit.domain.ShareUrlParser
import dev.sera.toolkit.domain.SubtitleChoices
import dev.sera.toolkit.domain.TrimSummary
import dev.sera.toolkit.domain.TrimValidator
import dev.sera.toolkit.domain.runCatchingCancellable
import dev.sera.toolkit.model.DownloadOption
import dev.sera.toolkit.model.ErrorCodes
import dev.sera.toolkit.model.HealthReport
import dev.sera.toolkit.model.JobError
import dev.sera.toolkit.model.MAX_FILENAME_LENGTH
import dev.sera.toolkit.model.MAX_SELECTED_ITEMS
import dev.sera.toolkit.model.MediaInfo
import dev.sera.toolkit.model.MediaItem
import dev.sera.toolkit.model.MediaKind
import dev.sera.toolkit.model.PackagingMode
import dev.sera.toolkit.model.ServiceInfo
import dev.sera.toolkit.model.SubtitleFormat
import dev.sera.toolkit.model.SubtitleRequest
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import kotlinx.coroutines.flow.Flow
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

sealed interface PendingMainDownloadAction {
    data object CurrentSelection : PendingMainDownloadAction
    data object Batch : PendingMainDownloadAction
    data class Retry(val taskId: String) : PendingMainDownloadAction
}

data class HomeUiState(
    val urlInput: String = "",
    val analyzing: Boolean = false,
    val analyzedUrl: String? = null,
    val mediaInfo: MediaInfo? = null,
    val selectedIds: Set<String> = emptySet(),
    val selectedKind: MediaKind = MediaKind.VIDEO,
    val selectedLabel: String? = null,
    val packaging: PackagingMode = PackagingMode.AUTO,
    val filename: String = "",
    val trimStart: String = "",
    val trimEnd: String = "",
    val subtitleTrack: String = "",
    val subtitleFormat: SubtitleFormat = SubtitleFormat.EMBED,
    val subtitlesOnly: Boolean = false,
    val showAdvanced: Boolean = false,
    val error: JobError? = null,
    val batchUrls: List<String> = emptyList(),
) {
    val activeKinds: List<MediaKind> by lazy(LazyThreadSafetyMode.NONE) {
        mediaInfo?.let { SelectionLogic.availableKinds(it, selectedIds) }.orEmpty()
    }

    val effectiveKind: MediaKind by lazy(LazyThreadSafetyMode.NONE) {
        if (selectedKind in activeKinds) selectedKind else activeKinds.firstOrNull() ?: selectedKind
    }

    val activeLabels: List<String> by lazy(LazyThreadSafetyMode.NONE) {
        mediaInfo?.let { SelectionLogic.qualityLabels(it, effectiveKind, selectedIds) }.orEmpty()
    }

    val effectiveLabel: String? by lazy(LazyThreadSafetyMode.NONE) {
        selectedLabel?.takeIf { it in activeLabels }
            ?: mediaInfo?.let { SelectionLogic.preferredLabelForKind(it, effectiveKind, selectedIds) }
            ?: activeLabels.firstOrNull()
    }

    val selection: ResolvedSelection? by lazy(LazyThreadSafetyMode.NONE) {
        mediaInfo?.let { SelectionLogic.resolveSelection(it, selectedIds, effectiveKind, effectiveLabel) }
    }

    val singleItem: MediaItem? by lazy(LazyThreadSafetyMode.NONE) {
        val info = mediaInfo ?: return@lazy null
        val resolved = selection ?: return@lazy null
        if (resolved.fileCount != 1) return@lazy null
        val firstOpt = resolved.optionIds.firstOrNull()
        info.items.firstOrNull { item -> item.options.any { it.id == firstOpt } }
            ?: info.items.firstOrNull { it.id in selectedIds }
    }

    val singleOption: DownloadOption? by lazy(LazyThreadSafetyMode.NONE) {
        singleItem?.options?.firstOrNull { it.id == selection?.optionIds?.firstOrNull() }
    }

    val subtitleChoices: SubtitleChoices? by lazy(LazyThreadSafetyMode.NONE) {
        SelectionLogic.subtitleChoices(singleItem, singleOption)
    }

    val canTrim: Boolean by lazy(LazyThreadSafetyMode.NONE) {
        val item = singleItem ?: return@lazy false
        val kind = singleOption?.kind ?: effectiveKind
        item.id.isNotEmpty() && (kind == MediaKind.VIDEO || kind == MediaKind.AUDIO)
    }

    val rawTrimSummary: TrimSummary by lazy(LazyThreadSafetyMode.NONE) {
        if (canTrim && singleItem != null) {
            TrimValidator.summarizeTrim(
                start = trimStart,
                end = trimEnd,
                durationSeconds = singleItem?.duration,
                totalBytes = selection?.totalBytes,
            )
        } else {
            TrimSummary.None
        }
    }

    val rawSubtitlesRequest: SubtitleRequest? by lazy(LazyThreadSafetyMode.NONE) {
        SelectionLogic.subtitleRequest(
            choices = subtitleChoices,
            value = subtitleTrack,
            format = subtitleFormat,
            only = subtitlesOnly,
        )
    }

    val effectiveSubtitlesRequest: SubtitleRequest? by lazy(LazyThreadSafetyMode.NONE) {
        if (rawTrimSummary != TrimSummary.None) null else rawSubtitlesRequest
    }

    val effectiveTrimSummary: TrimSummary by lazy(LazyThreadSafetyMode.NONE) {
        if (effectiveSubtitlesRequest != null) TrimSummary.None else rawTrimSummary
    }
}

sealed interface ConnectionTestState {
    data object Idle : ConnectionTestState
    data object Testing : ConnectionTestState
    data class Success(
        val health: HealthReport,
        val serviceInfo: ServiceInfo,
    ) : ConnectionTestState
    data class Failure(val error: JobError) : ConnectionTestState
}

sealed interface ServerUrlResolution {
    data object BlankDefault : ServerUrlResolution
    data class Valid(val normalizedUrl: String) : ServerUrlResolution
    data class Invalid(val error: JobError) : ServerUrlResolution
}

sealed interface UpdateCheckState {
    data object Idle : UpdateCheckState
    data object Checking : UpdateCheckState
    data class Completed(val result: UpdateCheckResult) : UpdateCheckState
}

sealed interface AppUpdateInstallState {
    data object Idle : AppUpdateInstallState
    data class NeedsPermission(val update: UpdateCheckResult.UpdateAvailable) : AppUpdateInstallState
    data class Downloading(
        val update: UpdateCheckResult.UpdateAvailable,
        val bytesDownloaded: Long,
        val totalBytes: Long?,
    ) : AppUpdateInstallState
    data class Verifying(val update: UpdateCheckResult.UpdateAvailable) : AppUpdateInstallState
    data class Installing(val update: UpdateCheckResult.UpdateAvailable) : AppUpdateInstallState
    data class PendingConfirmation(
        val update: UpdateCheckResult.UpdateAvailable,
        val confirmIntent: Intent,
    ) : AppUpdateInstallState
    data class Installed(val versionName: String) : AppUpdateInstallState
    data class Error(
        val update: UpdateCheckResult.UpdateAvailable,
        val message: String,
    ) : AppUpdateInstallState
}

data class SnackbarEvent(
    val message: String,
    val openDownloadsAction: Boolean = false,
)

internal interface MainViewModelPreferences {
    val settings: Flow<UserSettings>
    val history: Flow<List<HistoryEntry>>
    suspend fun setPreferredKind(kind: MediaKind?)
    suspend fun removeHistoryEntry(jobId: String)
    suspend fun clearHistory()
    suspend fun setServerUrl(url: String)
    suspend fun resetServerUrl()
    suspend fun setThemePreference(preference: ThemePreference)
    suspend fun setQuickDownload(enabled: Boolean)
    suspend fun setWifiOnly(enabled: Boolean)
    suspend fun setNotificationsPrompted(prompted: Boolean)
    suspend fun setLastUpdateCheckAtMs(epochMs: Long) {}
}

private class SeraMainViewModelPreferences(
    private val preferences: SeraPreferences,
) : MainViewModelPreferences {
    override val settings: Flow<UserSettings> = preferences.settings
    override val history: Flow<List<HistoryEntry>> = preferences.history
    override suspend fun setPreferredKind(kind: MediaKind?) = preferences.setPreferredKind(kind)
    override suspend fun removeHistoryEntry(jobId: String) = preferences.removeHistoryEntry(jobId)
    override suspend fun clearHistory() = preferences.clearHistory()
    override suspend fun setServerUrl(url: String) = preferences.setServerUrl(url)
    override suspend fun resetServerUrl() = preferences.resetServerUrl()
    override suspend fun setThemePreference(preference: ThemePreference) = preferences.setThemePreference(preference)
    override suspend fun setQuickDownload(enabled: Boolean) = preferences.setQuickDownload(enabled)
    override suspend fun setWifiOnly(enabled: Boolean) = preferences.setWifiOnly(enabled)
    override suspend fun setNotificationsPrompted(prompted: Boolean) = preferences.setNotificationsPrompted(prompted)
    override suspend fun setLastUpdateCheckAtMs(epochMs: Long) = preferences.setLastUpdateCheckAtMs(epochMs)
}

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

    private val updateChecker get() = updateCheckerProvider()
    private val appSelfUpdater get() = appSelfUpdaterProvider()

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

    private val _healthState = MutableStateFlow(HealthState())
    val healthState: StateFlow<HealthState> = _healthState.asStateFlow()

    private val _serviceInfo = MutableStateFlow<ServiceInfo?>(null)
    val serviceInfo: StateFlow<ServiceInfo?> = _serviceInfo.asStateFlow()

    private val _homeState = MutableStateFlow(HomeUiState())
    val homeState: StateFlow<HomeUiState> = _homeState.asStateFlow()

    private val _connectionTestState = MutableStateFlow<ConnectionTestState>(ConnectionTestState.Idle)
    val connectionTestState: StateFlow<ConnectionTestState> = _connectionTestState.asStateFlow()

    private val _updateCheckState = MutableStateFlow<UpdateCheckState>(UpdateCheckState.Idle)
    val updateCheckState: StateFlow<UpdateCheckState> = _updateCheckState.asStateFlow()

    private val _updateInstallState = MutableStateFlow<AppUpdateInstallState>(AppUpdateInstallState.Idle)
    val updateInstallState: StateFlow<AppUpdateInstallState> = _updateInstallState.asStateFlow()

    private val _dismissedUpdateTag = MutableStateFlow<String?>(null)
    val dismissedUpdateTag: StateFlow<String?> = _dismissedUpdateTag.asStateFlow()

    private val _snackbarEvents = MutableSharedFlow<SnackbarEvent>(extraBufferCapacity = 8)
    val snackbarEvents: SharedFlow<SnackbarEvent> = _snackbarEvents.asSharedFlow()

    private var analyzeJob: Job? = null
    private var statusJob: Job? = null
    private var connectionTestJob: Job? = null
    private var updateCheckJob: Job? = null
    private var updateInstallJob: Job? = null
    private var awaitingInstallPermissionUpdate: UpdateCheckResult.UpdateAvailable? = null
    private var activeInstallUpdate: UpdateCheckResult.UpdateAvailable? = null

    val maxItemsPerJob: Int
        get() = _serviceInfo.value?.limits?.maxItemsPerJob?.coerceIn(1, 200) ?: MAX_SELECTED_ITEMS

    init {
        viewModelScope.launch {
            var initialized = false
            preferences.settings
                .map { it.serverUrl }
                .distinctUntilChanged()
                .collect { serverUrl ->
                    if (initialized) {
                        analyzeJob?.cancel()
                        apiClient.invalidateServiceInfoCache()
                        _homeState.update { state ->
                            HomeUiState(urlInput = state.urlInput)
                        }
                    }
                    initialized = true
                    _healthState.value = HealthState()
                    _serviceInfo.value = null
                    refreshServerStatus(serverUrl)
                }
        }

        viewModelScope.launch {
            AppUpdateInstallBus.events.collect { event ->
                val matchedUpdate = activeInstallUpdate
                    ?: ((_updateCheckState.value as? UpdateCheckState.Completed)?.result as? UpdateCheckResult.UpdateAvailable)
                when (event) {
                    is AppUpdateInstallEvent.PendingUserAction -> {
                        if (matchedUpdate != null) {
                            _updateInstallState.value = AppUpdateInstallState.PendingConfirmation(
                                update = matchedUpdate,
                                confirmIntent = event.confirmIntent,
                            )
                        }
                    }
                    is AppUpdateInstallEvent.Succeeded -> {
                        activeInstallUpdate = null
                        val versionLabel = event.versionName
                            ?.takeIf { it.isNotBlank() }
                            ?: matchedUpdate?.versionName
                            ?: event.versionCode.toString()
                        _updateInstallState.value = AppUpdateInstallState.Installed(versionLabel)
                        emitSnackbar(resolveString(R.string.about_update_installed, versionLabel))
                    }
                    is AppUpdateInstallEvent.Failed -> {
                        activeInstallUpdate = null
                        if (event.cancelled) {
                            _updateInstallState.value = AppUpdateInstallState.Idle
                            emitSnackbar(resolveString(R.string.about_update_cancelled))
                        } else if (matchedUpdate != null) {
                            _updateInstallState.value = AppUpdateInstallState.Error(
                                update = matchedUpdate,
                                message = event.message,
                            )
                        } else {
                            _updateInstallState.value = AppUpdateInstallState.Idle
                            emitSnackbar(event.message)
                        }
                    }
                }
            }
        }

        if (autoCheckUpdates) {
            checkForUpdates(silent = true)
        }
    }

    fun refreshServerStatus(serverUrl: String? = null, manual: Boolean = false) {
        statusJob?.cancel()
        statusJob = viewModelScope.launch {
            val resolvedServerUrl = serverUrl ?: preferences.settings.first().serverUrl
            val healthDeferred = async {
                runCatchingCancellable { apiClient.fetchHealth(resolvedServerUrl) }
            }
            val infoDeferred = async {
                runCatchingCancellable { apiClient.fetchServiceInfo(resolvedServerUrl, forceRefresh = manual) }
            }
            val healthResult = healthDeferred.await()
            val infoResult = infoDeferred.await()

            _healthState.update { current ->
                healthResult.fold(
                    onSuccess = { HealthModel.nextHealth(current, HealthObservation.Ok(it)) },
                    onFailure = {
                        val next = HealthModel.nextHealth(current, HealthObservation.Failed)
                        if (manual && next.failures < HealthModel.FAILURES_BEFORE_DOWN) {
                            HealthModel.nextHealth(next, HealthObservation.Failed)
                        } else {
                            next
                        }
                    },
                )
            }
            infoResult.onSuccess { loaded ->
                _serviceInfo.value = loaded
                clampSelectionToLimit(loaded.limits.maxItemsPerJob)
            }
            val updated = _healthState.value
            if (!manual && healthResult.isFailure && updated.failures in 1 until HealthModel.FAILURES_BEFORE_DOWN) {
                delay(3_000L)
                val retryResult = runCatchingCancellable { apiClient.fetchHealth(resolvedServerUrl) }
                _healthState.update { current ->
                    retryResult.fold(
                        onSuccess = { HealthModel.nextHealth(current, HealthObservation.Ok(it)) },
                        onFailure = { HealthModel.nextHealth(current, HealthObservation.Failed) },
                    )
                }
                if (_serviceInfo.value == null) {
                    runCatchingCancellable { apiClient.fetchServiceInfo(resolvedServerUrl) }
                        .onSuccess { loaded ->
                            _serviceInfo.value = loaded
                            clampSelectionToLimit(loaded.limits.maxItemsPerJob)
                        }
                }
            }
        }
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
        _homeState.value = HomeUiState(
            urlInput = cleanUrl,
            analyzing = true,
            analyzedUrl = cleanUrl,
            batchUrls = keepBatch,
        )
        analyzeJob = viewModelScope.launch {
            val currentSettings = preferences.settings.first()
            val serverUrl = currentSettings.serverUrl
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

    fun saveServerUrl(rawUrl: String) {
        connectionTestJob?.cancel()
        connectionTestJob = null
        when (val resolved = resolveServerUrlInput(rawUrl)) {
            is ServerUrlResolution.BlankDefault -> {
                viewModelScope.launch {
                    preferences.resetServerUrl()
                    _connectionTestState.value = ConnectionTestState.Idle
                    emitSnackbar(resolveString(R.string.settings_reset_url))
                }
            }
            is ServerUrlResolution.Valid -> {
                viewModelScope.launch {
                    preferences.setServerUrl(resolved.normalizedUrl)
                    _connectionTestState.value = ConnectionTestState.Idle
                    emitSnackbar(resolveString(R.string.settings_saved_url))
                }
            }
            is ServerUrlResolution.Invalid -> {
                _connectionTestState.value = ConnectionTestState.Failure(resolved.error)
            }
        }
    }

    fun resetServerUrl() {
        connectionTestJob?.cancel()
        connectionTestJob = null
        viewModelScope.launch {
            preferences.resetServerUrl()
            _connectionTestState.value = ConnectionTestState.Idle
            emitSnackbar(resolveString(R.string.settings_reset_url))
        }
    }

    fun testConnection(rawUrl: String) {
        connectionTestJob?.cancel()
        connectionTestJob = null
        val target = when (val resolved = resolveServerUrlInput(rawUrl)) {
            is ServerUrlResolution.BlankDefault -> DEFAULT_SERVER_URL
            is ServerUrlResolution.Valid -> resolved.normalizedUrl
            is ServerUrlResolution.Invalid -> {
                _connectionTestState.value = ConnectionTestState.Failure(resolved.error)
                return
            }
        }
        connectionTestJob = viewModelScope.launch {
            _connectionTestState.value = ConnectionTestState.Testing
            try {
                val (health, info) = coroutineScope {
                    val healthDeferred = async { apiClient.fetchHealth(target) }
                    val infoDeferred = async { apiClient.fetchServiceInfo(target, forceRefresh = true) }
                    healthDeferred.await() to infoDeferred.await()
                }
                _connectionTestState.value = ConnectionTestState.Success(health, info)
            } catch (e: CancellationException) {
                throw e
            } catch (e: SeraApiException) {
                _connectionTestState.value = ConnectionTestState.Failure(e.apiError)
            } catch (_: Exception) {
                _connectionTestState.value = ConnectionTestState.Failure(
                    JobError(
                        code = ErrorCodes.NETWORK_ERROR,
                        message = "Could not connect to server.",
                        hint = "Check the URL and try again.",
                        retryable = true,
                    ),
                )
            }
        }
    }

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

    fun checkForUpdates(silent: Boolean = false) {
        updateCheckJob?.cancel()
        updateCheckJob = viewModelScope.launch {
            if (silent) {
                delay(STARTUP_UPDATE_CHECK_DELAY_MS)
                val lastCheck = preferences.settings.first().lastUpdateCheckAtMs
                if (lastCheck > 0L && System.currentTimeMillis() - lastCheck < UPDATE_CHECK_COOLDOWN_MS) {
                    return@launch
                }
            } else {
                _updateCheckState.value = UpdateCheckState.Checking
            }
            val result = withContext(Dispatchers.IO) {
                updateChecker.checkForUpdates(
                    currentVersionName = BuildConfig.VERSION_NAME,
                    currentVersionCode = BuildConfig.VERSION_CODE,
                )
            }
            if (result !is UpdateCheckResult.Error) {
                runCatchingCancellable {
                    preferences.setLastUpdateCheckAtMs(System.currentTimeMillis())
                }
            }
            if (silent && result is UpdateCheckResult.Error) {
                return@launch
            }
            if (!silent && result is UpdateCheckResult.UpdateAvailable) {
                _dismissedUpdateTag.value = null
            }
            _updateCheckState.value = UpdateCheckState.Completed(result)
        }
    }

    fun dismissUpdateBanner(tagName: String) {
        _dismissedUpdateTag.value = tagName
    }

    fun requestOrStartInAppUpdate(update: UpdateCheckResult.UpdateAvailable): Intent? {
        val currentState = _updateInstallState.value
        if (
            currentState is AppUpdateInstallState.Downloading ||
            currentState is AppUpdateInstallState.Verifying ||
            currentState is AppUpdateInstallState.Installing
        ) {
            return null
        }

        if (!update.canInstallInApp) {
            _updateInstallState.value = AppUpdateInstallState.Error(
                update = update,
                message = "In-app update metadata is missing for this release. Use the release page instead.",
            )
            return null
        }

        val app = getApplication<Application>()
        if (!appSelfUpdater.canInstallPackages(app)) {
            awaitingInstallPermissionUpdate = update
            _updateInstallState.value = AppUpdateInstallState.NeedsPermission(update)
            return appSelfUpdater.createInstallUnknownAppsIntent(app)
        }

        awaitingInstallPermissionUpdate = null
        launchDownloadAndInstall(update)
        return null
    }

    fun onResumeAfterInstallPermissionCheck() {
        val pending = awaitingInstallPermissionUpdate ?: return
        val app = getApplication<Application>()
        if (appSelfUpdater.canInstallPackages(app)) {
            awaitingInstallPermissionUpdate = null
            launchDownloadAndInstall(pending)
        }
    }

    fun cancelInAppUpdate() {
        updateInstallJob?.cancel()
        updateInstallJob = null
        awaitingInstallPermissionUpdate = null
        activeInstallUpdate = null
        _updateInstallState.value = AppUpdateInstallState.Idle
    }

    private fun launchDownloadAndInstall(update: UpdateCheckResult.UpdateAvailable) {
        val apkUrl = update.apkUrl ?: return
        val expectedSha256 = update.apkSha256 ?: return
        val versionCode = update.versionCode ?: return

        updateInstallJob?.cancel()
        activeInstallUpdate = update
        updateInstallJob = viewModelScope.launch {
            val app = getApplication<Application>()
            _updateInstallState.value = AppUpdateInstallState.Downloading(
                update = update,
                bytesDownloaded = 0L,
                totalBytes = update.apkSizeBytes,
            )

            try {
                val outcome = appSelfUpdater.downloadAndVerifyApk(
                    apkUrl = apkUrl,
                    expectedSha256 = expectedSha256,
                    versionCode = versionCode,
                    updatesDir = appSelfUpdater.updatesDirectory(app),
                    userAgentVersion = BuildConfig.VERSION_NAME,
                    onProgress = { downloaded, total ->
                        _updateInstallState.value = AppUpdateInstallState.Downloading(
                            update = update,
                            bytesDownloaded = downloaded,
                            totalBytes = total ?: update.apkSizeBytes,
                        )
                    },
                    onVerifying = {
                        _updateInstallState.value = AppUpdateInstallState.Verifying(update)
                    },
                )

                when (outcome) {
                    is ApkDownloadOutcome.Failed -> {
                        activeInstallUpdate = null
                        _updateInstallState.value = AppUpdateInstallState.Error(
                            update = update,
                            message = outcome.reason,
                        )
                    }
                    is ApkDownloadOutcome.Verified -> {
                        _updateInstallState.value = AppUpdateInstallState.Installing(update)
                        val committed = appSelfUpdater.installApkWithPackageInstaller(
                            context = app,
                            apkFile = outcome.file,
                            expectedVersionCode = versionCode,
                            versionName = update.versionName,
                        )
                        if (!committed) {
                            activeInstallUpdate = null
                            _updateInstallState.value = AppUpdateInstallState.Error(
                                update = update,
                                message = "Could not start the Android package installer.",
                            )
                        }
                    }
                }
            } catch (cancelled: CancellationException) {
                activeInstallUpdate = null
                throw cancelled
            } catch (_: Exception) {
                activeInstallUpdate = null
                _updateInstallState.value = AppUpdateInstallState.Error(
                    update = update,
                    message = "Update failed unexpectedly.",
                )
            }
        }
    }

    fun emitSnackbar(message: String, openDownloadsAction: Boolean = false) {
        _snackbarEvents.tryEmit(SnackbarEvent(message, openDownloadsAction))
    }

    companion object {
        private const val STARTUP_UPDATE_CHECK_DELAY_MS = 3_000L
        private const val UPDATE_CHECK_COOLDOWN_MS = 12L * 60L * 60L * 1_000L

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
