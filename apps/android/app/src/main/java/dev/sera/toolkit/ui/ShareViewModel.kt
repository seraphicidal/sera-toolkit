package dev.sera.toolkit.ui

import android.app.Application
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import dev.sera.toolkit.SeraApplication
import dev.sera.toolkit.data.SeraApiClient
import dev.sera.toolkit.data.SeraApiException
import dev.sera.toolkit.data.UserSettings
import dev.sera.toolkit.worker.DownloadCoordinator
import dev.sera.toolkit.domain.ResolvedSelection
import dev.sera.toolkit.domain.SelectionLogic
import dev.sera.toolkit.domain.ShareUrlParser
import dev.sera.toolkit.domain.runCatchingCancellable
import dev.sera.toolkit.model.ErrorCodes
import dev.sera.toolkit.model.JobError
import dev.sera.toolkit.model.MAX_SELECTED_ITEMS
import dev.sera.toolkit.model.MediaInfo
import dev.sera.toolkit.model.MediaKind
import dev.sera.toolkit.model.PackagingMode
import dev.sera.toolkit.model.ServiceInfo
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import java.util.concurrent.atomic.AtomicBoolean

sealed interface PendingShareAction {
    data class Quick(val urls: List<String>) : PendingShareAction
    data class Multiple(val urls: List<String>, val preferredKind: MediaKind?) : PendingShareAction
    data class Single(val state: ShareUiState.SingleReady) : PendingShareAction
}

sealed interface ShareCompletionEvent {
    val generation: Long
    data class QuickQueued(override val generation: Long, val count: Int) : ShareCompletionEvent
    data class MultipleQueued(override val generation: Long, val count: Int) : ShareCompletionEvent
    data class SingleQueued(override val generation: Long) : ShareCompletionEvent
}

sealed interface ShareUiState {
    data object Initializing : ShareUiState
    data class QuickPending(val urls: List<String>, val generation: Long) : ShareUiState
    data class NoUrlFound(val receivedPreview: String) : ShareUiState
    data class MultipleUrls(
        val urls: List<String>,
        val preferredKind: MediaKind?,
        val nodesOffline: Boolean = false,
    ) : ShareUiState
    data class SingleResolving(
        val url: String,
        val nodesOffline: Boolean = false,
    ) : ShareUiState
    data class SingleError(
        val url: String,
        val error: JobError,
        val nodesOffline: Boolean = false,
    ) : ShareUiState
    data class SingleReady(
        val sourceUrl: String,
        val serverUrl: String,
        val info: MediaInfo,
        val selectedIds: Set<String>,
        val selectedKind: MediaKind,
        val selectedLabel: String?,
        val packaging: PackagingMode = PackagingMode.AUTO,
        val maxItems: Int = MAX_SELECTED_ITEMS,
        val nodesOffline: Boolean = false,
    ) : ShareUiState {
        val activeKinds: List<MediaKind> by lazy(LazyThreadSafetyMode.NONE) {
            SelectionLogic.availableKinds(info, selectedIds)
        }

        val effectiveKind: MediaKind by lazy(LazyThreadSafetyMode.NONE) {
            if (selectedKind in activeKinds) selectedKind else activeKinds.firstOrNull() ?: selectedKind
        }

        val activeLabels: List<String> by lazy(LazyThreadSafetyMode.NONE) {
            SelectionLogic.qualityLabels(info, effectiveKind, selectedIds)
        }

        val effectiveLabel: String? by lazy(LazyThreadSafetyMode.NONE) {
            selectedLabel?.takeIf { it in activeLabels }
                ?: SelectionLogic.preferredLabelForKind(info, effectiveKind, selectedIds)
                ?: activeLabels.firstOrNull()
        }

        val selection: ResolvedSelection by lazy(LazyThreadSafetyMode.NONE) {
            SelectionLogic.resolveSelection(info, selectedIds, effectiveKind, effectiveLabel)
        }
    }
}

class ShareViewModel internal constructor(
    application: Application,
    settingsFlow: Flow<UserSettings>,
    private val loadCurrentSettings: suspend () -> UserSettings,
    private val apiClient: SeraApiClient,
    private val downloadCoordinator: DownloadCoordinator,
    private val markNotificationsPromptedAction: suspend () -> Unit,
) : AndroidViewModel(application) {
    constructor(application: Application) : this(application as SeraApplication)

    private constructor(app: SeraApplication) : this(
        application = app,
        settingsFlow = app.preferences.settings,
        loadCurrentSettings = { app.preferences.currentSettings() },
        apiClient = app.apiClient,
        downloadCoordinator = app.downloadCoordinator,
        markNotificationsPromptedAction = { app.preferences.setNotificationsPrompted(true) },
    )

    val loadedSettings: StateFlow<UserSettings?> = settingsFlow.stateIn(
        scope = viewModelScope,
        started = SharingStarted.Eagerly,
        initialValue = null,
    )

    val settings: StateFlow<UserSettings> = settingsFlow.stateIn(
        scope = viewModelScope,
        started = SharingStarted.Eagerly,
        initialValue = UserSettings(),
    )

    private val _uiState = MutableStateFlow<ShareUiState>(ShareUiState.Initializing)
    val uiState: StateFlow<ShareUiState> = _uiState.asStateFlow()

    private val _completionEvents = Channel<ShareCompletionEvent>(Channel.BUFFERED)
    val completionEvents: Flow<ShareCompletionEvent> = _completionEvents.receiveAsFlow()

    private var serviceInfo: ServiceInfo? = null
    private var resolveJob: Job? = null
    private var enqueueJob: Job? = null
    private var initialIntentHandled = false
    private var intentGeneration = 0L
    private var quickPermissionRequestedGeneration: Long? = null
    private var pendingAction: PendingShareAction? = null
    private var pendingActionGeneration: Long? = null
    private val submitting = AtomicBoolean(false)

    val currentGeneration: Long
        get() = intentGeneration

    fun handleInitialTexts(texts: List<String?>) {
        if (initialIntentHandled) return
        initialIntentHandled = true
        handleIncomingTexts(texts)
    }

    fun shouldRequestQuickPermission(generation: Long): Boolean {
        if (generation != intentGeneration) return false
        if (quickPermissionRequestedGeneration == generation) return false
        quickPermissionRequestedGeneration = generation
        return true
    }

    fun setPendingAction(action: PendingShareAction?, generation: Long = intentGeneration) {
        if (action == null) {
            pendingAction = null
            pendingActionGeneration = null
        } else if (generation == intentGeneration) {
            pendingAction = action
            pendingActionGeneration = generation
        }
    }

    fun onPermissionsResult() {
        val action = pendingAction
        val gen = pendingActionGeneration
        pendingAction = null
        pendingActionGeneration = null
        if (action != null && gen == intentGeneration) {
            submitAction(action, gen)
        }
    }

    fun submitAction(action: PendingShareAction, generation: Long = intentGeneration) {
        if (generation != intentGeneration) return
        if (!submitting.compareAndSet(false, true)) return
        enqueueJob = viewModelScope.launch {
            try {
                val event = when (action) {
                    is PendingShareAction.Quick -> {
                        enqueueQuick(action.urls)
                        ShareCompletionEvent.QuickQueued(generation, action.urls.size)
                    }
                    is PendingShareAction.Multiple -> {
                        enqueueMultiple(action.urls, action.preferredKind)
                        ShareCompletionEvent.MultipleQueued(generation, action.urls.size)
                    }
                    is PendingShareAction.Single -> {
                        val queued = enqueueSingleReady(action.state)
                        if (queued) ShareCompletionEvent.SingleQueued(generation) else null
                    }
                }
                if (event != null && generation == intentGeneration) {
                    _completionEvents.send(event)
                } else if (generation == intentGeneration) {
                    submitting.set(false)
                }
            } catch (e: CancellationException) {
                if (generation == intentGeneration) {
                    submitting.set(false)
                }
                throw e
            } catch (_: Exception) {
                if (generation == intentGeneration) {
                    submitting.set(false)
                }
            }
        }
    }

    fun handleIncomingTexts(texts: List<String?>) {
        initialIntentHandled = true
        val generation = ++intentGeneration
        quickPermissionRequestedGeneration = null
        pendingAction = null
        pendingActionGeneration = null
        submitting.set(false)
        enqueueJob?.cancel()
        enqueueJob = null
        resolveJob?.cancel()
        resolveJob = viewModelScope.launch {
            val currentSettings = loadCurrentSettings()
            val extracted = ShareUrlParser.extractFromIntentTexts(texts)
            val cleaned = extracted.map(ShareUrlParser::stripTrackingParams).distinct()

            if (cleaned.isEmpty()) {
                val preview = texts
                    .filterNotNull()
                    .map { it.trim() }
                    .filter { it.isNotEmpty() }
                    .joinToString("\n")
                    .take(240)
                _uiState.value = ShareUiState.NoUrlFound(preview)
                return@launch
            }

            if (currentSettings.quickDownload) {
                _uiState.value = ShareUiState.QuickPending(urls = cleaned, generation = generation)
                return@launch
            }

            if (cleaned.size > 1) {
                _uiState.value = ShareUiState.MultipleUrls(
                    urls = cleaned,
                    preferredKind = currentSettings.preferredKind,
                )
                fetchServiceInfoQuietly(currentSettings.serverUrl)
                return@launch
            }

            resolveSingleUrl(cleaned.first(), currentSettings)
        }
    }

    fun retrySingle() {
        val current = _uiState.value as? ShareUiState.SingleError ?: return
        resolveJob?.cancel()
        resolveJob = viewModelScope.launch {
            val currentSettings = loadCurrentSettings()
            resolveSingleUrl(current.url, currentSettings)
        }
    }

    private suspend fun fetchServiceInfoQuietly(serverUrl: String) {
        val loaded = runCatchingCancellable { apiClient.fetchServiceInfo(serverUrl) }.getOrNull() ?: return
        serviceInfo = loaded
        val offline = loaded.nodeAvailability?.enabled == true && loaded.nodeAvailability.healthyNodes == 0
        val clampedLimit = loaded.limits.maxItemsPerJob.coerceIn(1, 200)
        _uiState.update { state ->
            when (state) {
                is ShareUiState.MultipleUrls -> state.copy(nodesOffline = offline)
                is ShareUiState.SingleResolving -> state.copy(nodesOffline = offline)
                is ShareUiState.SingleError -> state.copy(nodesOffline = offline)
                is ShareUiState.SingleReady -> state.copy(
                    nodesOffline = offline,
                    maxItems = clampedLimit,
                    selectedIds = clampSelectedIds(state.info, state.selectedIds, clampedLimit),
                )
                else -> state
            }
        }
    }

    private suspend fun resolveSingleUrl(url: String, currentSettings: UserSettings) = coroutineScope {
        val serverUrl = currentSettings.serverUrl
        val initiallyOffline = serviceInfo?.nodeAvailability?.let { it.enabled && it.healthyNodes == 0 } ?: false
        _uiState.value = ShareUiState.SingleResolving(url = url, nodesOffline = initiallyOffline)

        val infoDeferred = async {
            runCatchingCancellable { apiClient.fetchServiceInfo(serverUrl) }.getOrNull()
        }

        try {
            val resolved = apiClient.resolveMedia(serverUrl, url)
            val fetchedServiceInfo = withTimeoutOrNull(SERVICE_INFO_AWAIT_TIMEOUT_MS) {
                infoDeferred.await()
            } ?: serviceInfo
            serviceInfo = fetchedServiceInfo
            val maxItems = fetchedServiceInfo?.limits?.maxItemsPerJob?.coerceIn(1, 200) ?: MAX_SELECTED_ITEMS
            val nodesOffline = fetchedServiceInfo?.nodeAvailability?.let { it.enabled && it.healthyNodes == 0 } ?: false
            val selectedIds = SelectionLogic.selectItemsUpToMax(resolved.items, maxItems)
            val available = SelectionLogic.availableKinds(resolved, selectedIds)
            val preferred = currentSettings.preferredKind
            val kind = if (preferred != null && preferred in available) {
                preferred
            } else {
                SelectionLogic.initialKind(resolved)
            }
            val label = SelectionLogic.preferredLabelForKind(resolved, kind, selectedIds)
            _uiState.value = ShareUiState.SingleReady(
                sourceUrl = url,
                serverUrl = serverUrl,
                info = resolved,
                selectedIds = selectedIds,
                selectedKind = kind,
                selectedLabel = label,
                maxItems = maxItems,
                nodesOffline = nodesOffline,
            )
        } catch (e: CancellationException) {
            throw e
        } catch (e: SeraApiException) {
            val fetchedServiceInfo = withTimeoutOrNull(SERVICE_INFO_AWAIT_TIMEOUT_MS) {
                infoDeferred.await()
            } ?: serviceInfo
            serviceInfo = fetchedServiceInfo
            val nodesOffline = fetchedServiceInfo?.nodeAvailability?.let { it.enabled && it.healthyNodes == 0 } ?: false
            _uiState.value = ShareUiState.SingleError(
                url = url,
                error = e.apiError,
                nodesOffline = nodesOffline,
            )
        } catch (_: Exception) {
            _uiState.value = ShareUiState.SingleError(
                url = url,
                error = JobError(
                    code = ErrorCodes.INTERNAL,
                    message = "Could not analyze this link.",
                    retryable = true,
                ),
            )
        } finally {
            infoDeferred.cancel()
        }
    }

    private fun clampSelectedIds(info: MediaInfo, selectedIds: Set<String>, limit: Int): Set<String> {
        if (selectedIds.size <= limit) return selectedIds
        val clamped = LinkedHashSet<String>(limit)
        for (item in info.items) {
            if (item.id in selectedIds) {
                clamped.add(item.id)
                if (clamped.size >= limit) break
            }
        }
        return clamped
    }

    fun selectSingleKind(kind: MediaKind) {
        _uiState.update { state ->
            if (state !is ShareUiState.SingleReady) return@update state
            val label = SelectionLogic.preferredLabelForKind(state.info, kind, state.selectedIds)
            state.copy(selectedKind = kind, selectedLabel = label)
        }
    }

    fun selectSingleLabel(label: String) {
        _uiState.update { state ->
            if (state !is ShareUiState.SingleReady) return@update state
            state.copy(selectedLabel = label)
        }
    }

    fun toggleSingleItem(itemId: String) {
        _uiState.update { state ->
            if (state !is ShareUiState.SingleReady) return@update state
            val next = LinkedHashSet(state.selectedIds)
            if (itemId in next) {
                next.remove(itemId)
            } else if (next.size < state.maxItems) {
                next.add(itemId)
            }
            state.copy(selectedIds = next)
        }
    }

    fun selectSingleItems(ids: Set<String>) {
        _uiState.update { state ->
            if (state !is ShareUiState.SingleReady) return@update state
            state.copy(selectedIds = clampSelectedIds(state.info, ids, state.maxItems))
        }
    }

    fun selectSinglePackaging(packaging: PackagingMode) {
        _uiState.update { state ->
            if (state !is ShareUiState.SingleReady) return@update state
            state.copy(packaging = packaging)
        }
    }

    fun selectMultiKind(kind: MediaKind?) {
        _uiState.update { state ->
            if (state !is ShareUiState.MultipleUrls) return@update state
            state.copy(preferredKind = kind)
        }
    }

    fun markNotificationsPrompted() {
        viewModelScope.launch {
            markNotificationsPromptedAction()
        }
    }

    suspend fun enqueueQuick(urls: List<String>) {
        val currentSettings = loadCurrentSettings()
        downloadCoordinator.enqueueQuickUrls(
            urls = urls,
            preferredKind = currentSettings.preferredKind,
            maxItemsPerJob = serviceInfo?.limits?.maxItemsPerJob ?: MAX_SELECTED_ITEMS,
        )
    }

    suspend fun enqueueMultiple(urls: List<String>, kind: MediaKind?) {
        downloadCoordinator.enqueueQuickUrls(
            urls = urls,
            preferredKind = kind,
            maxItemsPerJob = serviceInfo?.limits?.maxItemsPerJob ?: MAX_SELECTED_ITEMS,
        )
    }

    suspend fun enqueueSingleReady(state: ShareUiState.SingleReady): Boolean {
        val selection = state.selection
        if (selection.optionIds.isEmpty()) return false
        val selectedIndices = state.info.items
            .filter { it.id in state.selectedIds }
            .map { it.index }
        downloadCoordinator.enqueueResolved(
            sourceUrl = state.sourceUrl,
            info = state.info,
            optionIds = selection.optionIds,
            selectedItemIndices = selectedIndices,
            selectedKind = state.effectiveKind,
            selectedQualityLabel = state.effectiveLabel,
            packaging = state.packaging,
            filename = null,
            trim = null,
            subtitles = null,
            maxItemsPerJob = serviceInfo?.limits?.maxItemsPerJob ?: MAX_SELECTED_ITEMS,
        )
        return true
    }

    companion object {
        private const val SERVICE_INFO_AWAIT_TIMEOUT_MS = 1_000L
    }
}
