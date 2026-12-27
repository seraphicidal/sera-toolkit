package dev.sera.node.ui

import android.Manifest
import android.app.Application
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import androidx.compose.runtime.Immutable
import androidx.core.content.ContextCompat
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import dev.sera.node.ServiceLocator
import dev.sera.node.data.ActivityEndpointUnavailableException
import dev.sera.node.data.ActivitySyncState
import dev.sera.node.data.ConnectionTestResult
import dev.sera.node.data.EnvConfigParser
import dev.sera.node.data.FatalAuthException
import dev.sera.node.data.LogEntry
import dev.sera.node.data.NodePreferences
import dev.sera.node.data.NodeSettings
import dev.sera.node.data.ParsedEnvConfig
import dev.sera.node.data.SecretCipherException
import dev.sera.node.data.SeraNodeApiClient
import dev.sera.node.data.ThemePreference
import dev.sera.node.extractor.runCatchingCancellable
import dev.sera.node.model.NetworkState
import dev.sera.node.model.NodeRole
import dev.sera.node.model.TaskActivityEntry
import dev.sera.node.service.NodeForegroundService
import dev.sera.node.service.NodeRuntimeSnapshot
import dev.sera.node.service.NodeServiceState
import dev.sera.node.updater.UpdateState
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

@Immutable
data class SystemPermissionState(
    val ignoringBatteryOptimizations: Boolean = true,
    val canInstallUnknownApps: Boolean = true,
    val hasNotificationPermission: Boolean = true,
)

@Immutable
data class UiSnackbarMessage(
    val text: String,
    val actionLabel: String? = null,
    val isUndoClearLogs: Boolean = false,
)

@Immutable
sealed interface ConnectionTestUiState {
    data object Idle : ConnectionTestUiState
    data object Testing : ConnectionTestUiState
    data class Success(val latencyMs: Long, val message: String) : ConnectionTestUiState
    data class Error(val message: String, val isAuthError: Boolean = false) : ConnectionTestUiState
}

@Immutable
sealed interface SecretStorageState {
    data object Healthy : SecretStorageState
    data class Degraded(
        val message: String,
        val unreadableFields: Set<String> = emptySet(),
    ) : SecretStorageState
}

@Immutable
data class SecretStorageRePairState(
    val requiresRePair: Boolean = false,
    val message: String? = null,
    val unreadableFields: Set<String> = emptySet(),
) {
    val storageState: SecretStorageState
        get() = if (requiresRePair && !message.isNullOrBlank()) {
            SecretStorageState.Degraded(
                message = message,
                unreadableFields = unreadableFields,
            )
        } else {
            SecretStorageState.Healthy
        }
}

class NodeViewModel(application: Application) : AndroidViewModel(application) {
    private val appContext = application.applicationContext
    private val preferences = ServiceLocator.preferences(appContext)
    private val logStore = ServiceLocator.logStore(appContext)
    private val activityStore = ServiceLocator.activityStore(appContext)
    private val apiClient = ServiceLocator.apiClient(appContext)
    private val connectivityMonitor = ServiceLocator.connectivityMonitor(appContext)
    private val updateCoordinator = ServiceLocator.updateCoordinator(appContext)
    private val appSelfUpdater = ServiceLocator.appSelfUpdater(appContext)
    private val runtimeTracker = ServiceLocator.runtimeTracker()

    val settings: StateFlow<NodeSettings> = preferences.settings.stateIn(
        scope = viewModelScope,
        started = SharingStarted.WhileSubscribed(5_000),
        initialValue = NodeSettings(),
    )

    val themePreference: StateFlow<ThemePreference> = preferences.settings
        .map { it.themePreference }
        .distinctUntilChanged()
        .stateIn(
            scope = viewModelScope,
            started = SharingStarted.WhileSubscribed(5_000),
            initialValue = ThemePreference.SYSTEM,
        )

    val snapshot: StateFlow<NodeRuntimeSnapshot> = runtimeTracker.snapshot

    val networkState: StateFlow<NetworkState> = connectivityMonitor.networkState

    val updateState: StateFlow<UpdateState> = updateCoordinator.state

    val logs: StateFlow<List<LogEntry>> = logStore.entries

    val activityEntries: StateFlow<List<TaskActivityEntry>> = activityStore.entries

    val ipLabels: StateFlow<Map<String, String>> = activityStore.ipLabels

    val activitySyncState: StateFlow<ActivitySyncState> = activityStore.syncState

    private val _permissions = MutableStateFlow(readPermissions())
    val permissions: StateFlow<SystemPermissionState> = _permissions.asStateFlow()

    private val _messages = MutableSharedFlow<UiSnackbarMessage>(extraBufferCapacity = 16)
    val messages: SharedFlow<UiSnackbarMessage> = _messages.asSharedFlow()

    private val _connectionTestState = MutableStateFlow<ConnectionTestUiState>(ConnectionTestUiState.Idle)
    val connectionTestState: StateFlow<ConnectionTestUiState> = _connectionTestState.asStateFlow()

    private val _secretStorageState = MutableStateFlow(SecretStorageRePairState())
    val secretStorageState: StateFlow<SecretStorageRePairState> = _secretStorageState.asStateFlow()

    private var connectionTestJob: Job? = null
    private var activityRefreshJob: Job? = null
    private var lastClearedLogs: List<LogEntry> = emptyList()

    init {
        viewModelScope.launch {
            updateCoordinator.refreshToolsStatus()
        }
        viewModelScope.launch {
            preferences.settings
                .map { it.unreadableSecretFields }
                .distinctUntilChanged()
                .collect { unreadableFields ->
                    val nextState = resolveSecretStorageState(unreadableFields)
                    val previousState = _secretStorageState.value
                    _secretStorageState.value = nextState
                    if (nextState.requiresRePair && nextState.message != null) {
                        logStore.error("SECURITY", nextState.message)
                        if (NodePreferences.FIELD_NODE_TOKEN in unreadableFields) {
                            runtimeTracker.update { snap ->
                                if (!snap.isServiceRunning || snap.serviceState == NodeServiceState.UNCONFIGURED) {
                                    snap.copy(lastError = nextState.message)
                                } else {
                                    snap
                                }
                            }
                        }
                        emitMessage(nextState.message)
                    } else if (previousState.requiresRePair && !nextState.requiresRePair) {
                        runtimeTracker.update { snap ->
                            if (snap.lastError == previousState.message) {
                                snap.copy(lastError = null)
                            } else {
                                snap
                            }
                        }
                    }
                }
        }
    }

    fun refreshPermissions() {
        _permissions.value = readPermissions()
    }

    private fun readPermissions(): SystemPermissionState {
        val pm = appContext.getSystemService(Context.POWER_SERVICE) as PowerManager
        val ignoringBattery = pm.isIgnoringBatteryOptimizations(appContext.packageName)
        val canInstall = appSelfUpdater.canInstallPackages(appContext)
        val hasNotif = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            ContextCompat.checkSelfPermission(
                appContext,
                Manifest.permission.POST_NOTIFICATIONS,
            ) == PackageManager.PERMISSION_GRANTED
        } else {
            true
        }
        return SystemPermissionState(
            ignoringBatteryOptimizations = ignoringBattery,
            canInstallUnknownApps = canInstall,
            hasNotificationPermission = hasNotif,
        )
    }

    fun startNode() {
        viewModelScope.launch {
            val current = preferences.current()
            if (NodePreferences.FIELD_NODE_TOKEN in current.unreadableSecretFields) {
                val state = resolveSecretStorageState(current.unreadableSecretFields)
                _secretStorageState.value = state
                emitMessage(state.message ?: KEYSTORE_REPAIR_FALLBACK_MESSAGE)
                return@launch
            }
            if (!current.isConfigured) {
                emitMessage("Configure Server URL and Node Token in Settings first")
                return@launch
            }
            preferences.setServiceEnabled(enabled = true, explicitStop = false)
            NodeForegroundService.start(appContext)
        }
    }

    fun stopNode() {
        viewModelScope.launch {
            preferences.setServiceEnabled(enabled = false, explicitStop = true)
            NodeForegroundService.stop(appContext)
        }
    }

    fun pauseNode() {
        NodeForegroundService.pause(appContext)
    }

    fun resumeNode() {
        NodeForegroundService.resume(appContext)
    }

    fun checkAndInstallAllUpdates() {
        viewModelScope.launch {
            val summary = updateCoordinator.checkAndApplyUpdates(force = true, allowAppInstall = true)
            emitMessage(summary)
        }
    }

    fun forceRefreshTools() {
        viewModelScope.launch {
            val summary = updateCoordinator.forceRefreshTools()
            emitMessage(summary)
        }
    }

    fun setThemePreference(preference: ThemePreference) {
        viewModelScope.launch {
            preferences.setThemePreference(preference)
        }
    }

    fun resetConnectionTest() {
        connectionTestJob?.cancel()
        _connectionTestState.value = ConnectionTestUiState.Idle
    }

    fun testConnection(rawBaseUrl: String, rawToken: String, rawNodeId: String = "") {
        val normalizedUrl = NodeSettings.normalizeBaseUrl(rawBaseUrl)
        val trimmedToken = rawToken.trim()
        val trimmedNodeId = rawNodeId.trim().ifEmpty { null }
        if (normalizedUrl.isBlank() || normalizedUrl.toHttpUrlOrNull() == null) {
            _connectionTestState.value = ConnectionTestUiState.Error("Enter a valid Server URL before testing")
            return
        }
        if (trimmedToken.isBlank()) {
            _connectionTestState.value = ConnectionTestUiState.Error("Enter a Node Token before testing")
            return
        }
        connectionTestJob?.cancel()
        _connectionTestState.value = ConnectionTestUiState.Testing
        connectionTestJob = viewModelScope.launch {
            val result = apiClient.testConnection(normalizedUrl, trimmedToken, trimmedNodeId)
            when (result) {
                is ConnectionTestResult.Success -> {
                    _connectionTestState.value = ConnectionTestUiState.Success(
                        latencyMs = result.latencyMs,
                        message = result.message,
                    )
                    logStore.info("NET", "Connection test succeeded (${result.latencyMs} ms)")
                }

                is ConnectionTestResult.AuthRejected -> {
                    _connectionTestState.value = ConnectionTestUiState.Error(
                        message = result.message,
                        isAuthError = true,
                    )
                    logStore.warn("NET", "Connection test rejected (${result.statusCode})")
                }

                is ConnectionTestResult.Failure -> {
                    _connectionTestState.value = ConnectionTestUiState.Error(
                        message = result.message,
                        isAuthError = false,
                    )
                    logStore.warn("NET", "Connection test failed: ${result.message}")
                }
            }
        }
    }

    fun saveConfiguration(
        apiBaseUrl: String,
        nodeToken: String,
        nodeId: String,
        nodeRole: NodeRole,
        enableYoutube: Boolean,
        enableInstagram: Boolean,
        enableAllProviders: Boolean,
        instagramSessionId: String,
        youtubePlayerClients: String,
        youtubePotProviderUrl: String,
        redditClientId: String,
        redditClientSecret: String,
        allowCellular: Boolean,
        allowWifi: Boolean,
        onlyWhileCharging: Boolean,
        autoStartOnBoot: Boolean,
        autoUpdateApp: Boolean,
        autoUpdateTools: Boolean,
        preferredCapacity: Int,
        githubReleasesRepo: String,
        themePreference: ThemePreference,
    ) {
        viewModelScope.launch {
            val previousBaseUrl = settings.value.apiBaseUrl
            try {
                preferences.saveConfiguration(
                    apiBaseUrl = apiBaseUrl,
                    nodeToken = nodeToken,
                    nodeId = nodeId,
                    nodeRole = nodeRole,
                    enableYoutube = enableYoutube,
                    enableInstagram = enableInstagram,
                    enableAllProviders = enableAllProviders,
                    instagramSessionId = instagramSessionId,
                    youtubePlayerClients = youtubePlayerClients,
                    youtubePotProviderUrl = youtubePotProviderUrl,
                    redditClientId = redditClientId,
                    redditClientSecret = redditClientSecret,
                    allowCellular = allowCellular,
                    allowWifi = allowWifi,
                    onlyWhileCharging = onlyWhileCharging,
                    autoStartOnBoot = autoStartOnBoot,
                    autoUpdateApp = autoUpdateApp,
                    autoUpdateTools = autoUpdateTools,
                    preferredCapacity = preferredCapacity,
                    githubReleasesRepo = githubReleasesRepo,
                    themePreference = themePreference,
                )
                val updated = preferences.current()
                if (updated.apiBaseUrl != previousBaseUrl) {
                    activityStore.updateSyncState { it.copy(serverSupported = true, lastError = null) }
                }
                _secretStorageState.value = resolveSecretStorageState(updated.unreadableSecretFields)
                logStore.info("NODE", "Configuration saved")
                emitMessage("Settings saved")
            } catch (error: SecretCipherException) {
                val message = formatKeystoreWriteFailureMessage(error)
                _secretStorageState.value = SecretStorageRePairState(
                    requiresRePair = true,
                    message = message,
                    unreadableFields = settings.value.unreadableSecretFields,
                )
                logStore.error("SECURITY", message)
                emitMessage(message)
            }
        }
    }

    suspend fun parseEnvConfigAsync(rawText: String): ParsedEnvConfig =
        withContext(Dispatchers.Default) {
            EnvConfigParser.parse(rawText)
        }

    fun applyImportedEnvConfig(parsed: ParsedEnvConfig) {
        if (parsed.importedFields.isNotEmpty()) {
            viewModelScope.launch {
                val previousBaseUrl = settings.value.apiBaseUrl
                try {
                    preferences.applyImportedEnv(parsed)
                    val updated = preferences.current()
                    if (updated.apiBaseUrl != previousBaseUrl) {
                        activityStore.updateSyncState { it.copy(serverSupported = true, lastError = null) }
                    }
                    _secretStorageState.value = resolveSecretStorageState(updated.unreadableSecretFields)
                    val summary = parsed.importedFields.joinToString(", ")
                    logStore.info("NODE", "Imported from .env: $summary")
                    emitMessage("Imported: $summary")
                } catch (error: SecretCipherException) {
                    val message = formatKeystoreWriteFailureMessage(error)
                    _secretStorageState.value = SecretStorageRePairState(
                        requiresRePair = true,
                        message = message,
                        unreadableFields = settings.value.unreadableSecretFields,
                    )
                    logStore.error("SECURITY", message)
                    emitMessage(message)
                }
            }
        } else {
            emitMessage("No recognized SERA_* keys found")
        }
    }

    fun refreshActivity(showErrorSnackbar: Boolean = false) {
        if (activityRefreshJob?.isActive == true) return
        activityRefreshJob = viewModelScope.launch {
            val current = preferences.current()
            if (!current.isConfigured) {
                if (showErrorSnackbar) {
                    emitMessage("Configure Server URL and Node Token first")
                }
                return@launch
            }
            activityStore.updateSyncState { it.copy(isRefreshing = true) }
            try {
                val remote = apiClient.fetchActivity(current.apiBaseUrl, current.nodeToken, limit = 150)
                activityStore.mergeRemoteEntries(remote)
                activityStore.updateSyncState {
                    it.copy(
                        isRefreshing = false,
                        lastSyncedAtMs = System.currentTimeMillis(),
                        lastError = null,
                        serverSupported = true,
                    )
                }
            } catch (cancelled: CancellationException) {
                activityStore.updateSyncState { it.copy(isRefreshing = false) }
                throw cancelled
            } catch (_: ActivityEndpointUnavailableException) {
                activityStore.updateSyncState {
                    it.copy(
                        isRefreshing = false,
                        lastError = null,
                        serverSupported = false,
                    )
                }
            } catch (authError: FatalAuthException) {
                val message = "Tracker auth rejected (HTTP ${authError.statusCode})"
                activityStore.updateSyncState {
                    it.copy(isRefreshing = false, lastError = message)
                }
                if (showErrorSnackbar) emitMessage(message)
            } catch (error: Exception) {
                val formatted = SeraNodeApiClient.formatConnectionError(
                    error,
                    current.apiBaseUrl.toHttpUrlOrNull(),
                )
                activityStore.updateSyncState {
                    it.copy(isRefreshing = false, lastError = formatted)
                }
                if (showErrorSnackbar) emitMessage("Sync failed: $formatted")
            }
        }
    }

    fun setIpLabel(ip: String, label: String) {
        val clean = label.trim()
        activityStore.setIpLabel(ip, clean)
        if (clean.isEmpty()) {
            emitMessage("Cleared nickname for $ip")
        } else {
            emitMessage("Labeled $ip as \"$clean\"")
        }
    }

    fun clearActivity() {
        viewModelScope.launch {
            activityStore.clearAll()
            val current = preferences.current()
            if (current.isConfigured) {
                runCatchingCancellable { apiClient.clearServerActivity(current.apiBaseUrl, current.nodeToken) }
            }
            emitMessage("Request tracker cleared")
        }
    }

    fun clearLogsWithUndo() {
        val cleared = logStore.clearAndSnapshot()
        if (cleared.isNotEmpty()) {
            lastClearedLogs = cleared
            _messages.tryEmit(
                UiSnackbarMessage(
                    text = "Cleared ${cleared.size} log entries",
                    actionLabel = "Undo",
                    isUndoClearLogs = true,
                ),
            )
        }
    }

    fun undoClearLogs() {
        val previous = lastClearedLogs
        if (previous.isNotEmpty()) {
            logStore.restore(previous)
            lastClearedLogs = emptyList()
        }
    }

    fun notifyMessage(text: String) {
        emitMessage(text)
    }

    private fun emitMessage(text: String) {
        _messages.tryEmit(UiSnackbarMessage(text = text))
    }

    fun batteryOptimizationIntent(): Intent {
        return Intent(
            Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
            Uri.parse("package:${appContext.packageName}"),
        ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    }

    fun fallbackBatteryOptimizationIntent(): Intent {
        return Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    }

    fun installUnknownAppsIntent(): Intent = appSelfUpdater.createInstallUnknownAppsIntent(appContext)

    companion object {
        private const val KEYSTORE_REPAIR_FALLBACK_MESSAGE =
            "Android Keystore could not decrypt saved credentials. Re-enter your Node Token in Settings to re-pair."

        internal fun resolveSecretStorageState(unreadableFields: Set<String>): SecretStorageRePairState {
            if (unreadableFields.isEmpty()) {
                return SecretStorageRePairState()
            }
            val message = if (NodePreferences.FIELD_NODE_TOKEN in unreadableFields) {
                KEYSTORE_REPAIR_FALLBACK_MESSAGE
            } else {
                val labels = unreadableFields.map { field ->
                    when (field) {
                        NodePreferences.FIELD_INSTAGRAM_SESSION_ID -> "Instagram Session ID"
                        NodePreferences.FIELD_REDDIT_CLIENT_SECRET -> "Reddit Client Secret"
                        else -> field
                    }
                }.sorted().joinToString(", ")
                "Android Keystore could not decrypt saved $labels. Re-enter credentials in Settings to re-pair."
            }
            return SecretStorageRePairState(
                requiresRePair = true,
                message = message,
                unreadableFields = unreadableFields,
            )
        }

        internal fun formatKeystoreWriteFailureMessage(error: SecretCipherException): String {
            val detail = error.message?.trim()?.takeIf { it.isNotEmpty() }
            return if (detail != null) {
                "Could not encrypt credentials with Android Keystore ($detail). Re-pair in Settings after unlocking the device."
            } else {
                "Could not encrypt credentials with Android Keystore. Re-pair in Settings after unlocking the device."
            }
        }
    }
}
