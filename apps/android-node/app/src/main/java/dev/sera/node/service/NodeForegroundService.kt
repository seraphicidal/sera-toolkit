package dev.sera.node.service

import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import dev.sera.node.BuildConfig
import dev.sera.node.SeraNodeApplication
import dev.sera.node.ServiceLocator
import dev.sera.node.data.ApiStatusException
import dev.sera.node.data.ClaimOutcome
import dev.sera.node.data.FatalAuthException
import dev.sera.node.data.NodeSettings
import dev.sera.node.data.SeraNodeApiClient
import dev.sera.node.extractor.ToolSwapDrainGate
import dev.sera.node.extractor.runCatchingCancellable
import dev.sera.node.model.ClaimRequest
import dev.sera.node.model.NodeRole
import dev.sera.node.model.ToolsVersionInfo
import dev.sera.node.updater.UpdateCoordinator
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import okhttp3.Call
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import kotlin.math.max
import kotlin.math.min

class NodeForegroundService : Service() {
    private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private val isPaused = AtomicBoolean(false)
    private val stoppedDueToAuthError = AtomicBoolean(false)
    private val disconnectController = DisconnectDrainController()
    private val startupStateReady = CompletableDeferred<Unit>()
    private var orphanReapReady: CompletableDeferred<Unit> = CompletableDeferred<Unit>().apply { complete(Unit) }
    private var commandSerializer: ServiceCommandSerializer? = null
    private val latestSettingsRef = AtomicReference<NodeSettings?>(null)
    private val cachedToolsInfoRef = AtomicReference<ToolsVersionInfo?>(null)
    private val activeClaimCall = AtomicReference<Call?>(null)
    private val claimCancelledIntentionally = AtomicBoolean(false)
    private val activeTasks = ConcurrentHashMap<String, Job>()
    private val activeTaskKinds = ConcurrentHashMap<String, String>()
    private val wakeSignal = Channel<Unit>(Channel.CONFLATED)

    private lateinit var powerManager: NodePowerManager
    private lateinit var taskExecutor: NodeTaskExecutor

    private val notificationLock = Any()
    private var lastNotificationAtMs = 0L
    private var notificationRefreshJob: Job? = null
    private var mainLoopJob: Job? = null
    private var periodicUpdateJob: Job? = null

    private fun cancelActiveClaim() {
        val call = activeClaimCall.get() ?: return
        claimCancelledIntentionally.set(true)
        call.cancel()
    }

    private val drainStateListener: () -> Unit = {
        if (ToolSwapDrainGate.shared.isDrainRequested()) {
            cancelActiveClaim()
        }
        signalLoopWake()
    }

    override fun onCreate() {
        super.onCreate()
        stoppedDueToAuthError.set(false)
        val notifications = ServiceLocator.notificationManager(this)
        val tracker = ServiceLocator.runtimeTracker()
        notifications.ensureChannels()
        val initialSnapshot = tracker.snapshot.value.copy(
            serviceState = NodeServiceState.STARTING,
            isServiceRunning = true,
            startedAtMs = System.currentTimeMillis(),
            lastError = null,
            authFailureCount = 0,
        )
        tracker.update { initialSnapshot }
        startForegroundWithType(notifications.buildStatusNotification(initialSnapshot, 0L, isPaused = false))

        powerManager = NodePowerManager(
            context = this,
            onChargingChanged = { chargingNow ->
                tracker.update { it.copy(isCharging = chargingNow) }
            },
            onPowerBroadcast = {
                if (!powerManager.isCharging && latestSettingsRef.get()?.onlyWhileCharging == true) {
                    cancelActiveClaim()
                }
                signalLoopWake()
            },
        )
        taskExecutor = NodeTaskExecutor(
            serviceScope = serviceScope,
            cacheDir = cacheDir,
            latestSettingsRef = latestSettingsRef,
            activeTasks = activeTasks,
            activeTaskKinds = activeTaskKinds,
            disconnectController = disconnectController,
            powerManager = powerManager,
            tracker = tracker,
            apiClient = ServiceLocator.apiClient(this),
            taskRunner = ServiceLocator.taskRunner(this),
            preferences = ServiceLocator.preferences(this),
            connectivity = ServiceLocator.connectivityMonitor(this),
            activityStore = ServiceLocator.activityStore(this),
            logStore = ServiceLocator.logStore(this),
            syncPowerLocks = ::syncPowerLocks,
            refreshNotification = ::refreshNotification,
            signalLoopWake = ::signalLoopWake,
            sendServerDisconnect = ::sendServerDisconnect,
        )

        ServiceLocator.connectivityMonitor(this).start()
        powerManager.registerBatteryObserver()
        ToolSwapDrainGate.shared.setStateChangeListener(drainStateListener)
        commandSerializer = ServiceCommandSerializer(serviceScope) { command, isStopSuperseded ->
            handleServiceCommand(command, isStopSuperseded)
        }
        orphanReapReady = SeraNodeApplication.ensureOrphanReapStarted(
            scope = serviceScope,
            cacheRoot = cacheDir,
            activeTaskIdsProvider = { activeTasks.keys.toSet() + ToolSwapDrainGate.shared.activeTaskIdsSnapshot() },
        )
        observeNetworkAndSettings()
        startMainLoops()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val action = intent?.action
        if (action == ACTION_STOP || action == ACTION_PAUSE) {
            cancelActiveClaim()
        }
        commandSerializer?.enqueue(action, startId)
        return if (action == ACTION_STOP) START_NOT_STICKY else START_STICKY
    }

    private suspend fun handleServiceCommand(
        command: ServiceCommand,
        isStopSuperseded: (Int) -> Boolean,
    ) {
        when (command.action) {
            ACTION_STOP -> {
                if (isStopSuperseded(command.startId)) return
                stoppedDueToAuthError.set(false)
                isPaused.set(true)
                cancelActiveClaim()
                startupStateReady.complete(Unit)
                val prefs = ServiceLocator.preferences(this@NodeForegroundService)
                val current = latestSettingsRef.get() ?: runCatchingCancellable { prefs.current() }.getOrNull()
                if (isStopSuperseded(command.startId)) return
                prefs.setServiceEnabled(enabled = false, explicitStop = true)
                prefs.setServicePaused(false)
                latestSettingsRef.updateAndGet {
                    it?.copy(serviceEnabled = false, userExplicitlyStopped = true, servicePaused = false)
                }
                if (isStopSuperseded(command.startId)) return
                notifyServerDisconnectIfConnected(current, forceImmediate = true)
                if (!isStopSuperseded(command.startId) && commandSerializer?.hasPendingStart() != true) {
                    stopSelfResult(command.startId)
                }
            }

            ACTION_PAUSE -> {
                isPaused.set(true)
                cancelActiveClaim()
                startupStateReady.complete(Unit)
                val prefs = ServiceLocator.preferences(this@NodeForegroundService)
                val current = latestSettingsRef.get() ?: runCatchingCancellable { prefs.current() }.getOrNull()
                prefs.setServicePaused(true)
                latestSettingsRef.updateAndGet { it?.copy(servicePaused = true) }
                notifyServerDisconnectIfConnected(current)
                syncPowerLocks()
                signalLoopWake()
                refreshNotification(immediate = true)
            }

            ACTION_RESUME -> {
                isPaused.set(false)
                disconnectController.cancelDeferredDisconnect()
                startupStateReady.complete(Unit)
                ServiceLocator.preferences(this@NodeForegroundService).setServicePaused(false)
                latestSettingsRef.updateAndGet { it?.copy(servicePaused = false) }
                syncPowerLocks()
                signalLoopWake()
                refreshNotification(immediate = true)
            }

            ACTION_CHECK_UPDATES -> {
                if (!startupStateReady.isCompleted) {
                    val current = ServiceLocator.preferences(this@NodeForegroundService).current()
                    latestSettingsRef.set(current)
                    isPaused.set(current.servicePaused)
                    startupStateReady.complete(Unit)
                }
                serviceScope.launch {
                    ServiceLocator.updateCoordinator(this@NodeForegroundService)
                        .checkAndApplyUpdates(force = true, allowAppInstall = true)
                    refreshNotification(immediate = true)
                }
            }

            ACTION_START -> {
                stoppedDueToAuthError.set(false)
                isPaused.set(false)
                disconnectController.cancelDeferredDisconnect()
                val prefs = ServiceLocator.preferences(this@NodeForegroundService)
                prefs.setServiceEnabled(enabled = true, explicitStop = false)
                prefs.setServicePaused(false)
                latestSettingsRef.updateAndGet {
                    it?.copy(serviceEnabled = true, userExplicitlyStopped = false, servicePaused = false)
                }
                startupStateReady.complete(Unit)
                syncPowerLocks()
                signalLoopWake()
                refreshNotification(immediate = true)
            }

            else -> {
                if (isStopSuperseded(command.startId)) return
                val current = ServiceLocator.preferences(this@NodeForegroundService).current()
                latestSettingsRef.set(current)
                if (NodeServicePolicy.shouldStopOnStickyRestart(current.serviceEnabled)) {
                    if (isStopSuperseded(command.startId)) return
                    isPaused.set(true)
                    cancelActiveClaim()
                    startupStateReady.complete(Unit)
                    if (!isStopSuperseded(command.startId) && commandSerializer?.hasPendingStart() != true) {
                        stopSelfResult(command.startId)
                    }
                    return
                }
                isPaused.set(current.servicePaused)
                if (current.servicePaused) {
                    cancelActiveClaim()
                } else {
                    disconnectController.cancelDeferredDisconnect()
                }
                startupStateReady.complete(Unit)
                syncPowerLocks()
                signalLoopWake()
                refreshNotification(immediate = true)
            }
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        ToolSwapDrainGate.shared.removeStateChangeListener(drainStateListener)
        commandSerializer?.close()
        commandSerializer = null
        cancelActiveClaim()
        mainLoopJob?.cancel()
        periodicUpdateJob?.cancel()
        synchronized(notificationLock) {
            notificationRefreshJob?.cancel()
            notificationRefreshJob = null
        }
        activeTasks.values.forEach { it.cancel() }
        activeTasks.clear()
        activeTaskKinds.clear()
        ToolSwapDrainGate.shared.clearActiveWork()
        disconnectController.reset()
        if (::powerManager.isInitialized) {
            powerManager.unregisterBatteryObserver()
            powerManager.releaseAllPowerLocks()
        }
        ServiceLocator.runtimeTracker().resetStopped(preserveAuthError = stoppedDueToAuthError.get())
        serviceScope.cancel()
        super.onDestroy()
    }

    private fun startForegroundWithType(notification: android.app.Notification) {
        val fgsType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
        } else {
            0
        }
        ServiceCompat.startForeground(
            this,
            NodeNotificationManager.STATUS_NOTIFICATION_ID,
            notification,
            fgsType,
        )
    }

    private fun observeNetworkAndSettings() {
        val connectivity = ServiceLocator.connectivityMonitor(this)
        val tracker = ServiceLocator.runtimeTracker()
        val preferences = ServiceLocator.preferences(this)

        serviceScope.launch {
            connectivity.networkState.collectLatest { net ->
                tracker.update {
                    it.copy(
                        transport = net.transport,
                        isConnected = net.isConnected,
                    )
                }
                syncPowerLocks()
                refreshNotification()
                signalLoopWake()
            }
        }

        serviceScope.launch {
            connectivity.handoffEvents.collect { net ->
                ServiceLocator.logStore(this@NodeForegroundService)
                    .info("NET", "Network handoff detected -> ${net.transport.displayLabel} (epoch ${net.epoch})")
                cancelActiveClaim()
                signalLoopWake()
            }
        }

        serviceScope.launch {
            preferences.settings.collectLatest { updated ->
                val previous = latestSettingsRef.getAndSet(updated)
                if (previous != null && claimRelevantSettingsChanged(previous, updated)) {
                    val identityChanged = previous.nodeId != updated.nodeId ||
                        previous.apiBaseUrl != updated.apiBaseUrl ||
                        previous.nodeToken != updated.nodeToken
                    cancelActiveClaim()
                    if (identityChanged && disconnectController.isConnected()) {
                        disconnectController.markDisconnectedIfIdle()
                        serviceScope.launch {
                            sendServerDisconnect(previous)
                        }
                    }
                }
                refreshNotification()
                signalLoopWake()
            }
        }
    }

    private fun claimRelevantSettingsChanged(prev: NodeSettings, next: NodeSettings): Boolean =
        prev.apiBaseUrl != next.apiBaseUrl ||
            prev.nodeToken != next.nodeToken ||
            prev.nodeId != next.nodeId ||
            prev.nodeRole != next.nodeRole ||
            prev.enableYoutube != next.enableYoutube ||
            prev.enableInstagram != next.enableInstagram ||
            prev.enableAllProviders != next.enableAllProviders ||
            prev.preferredCapacity != next.preferredCapacity ||
            prev.allowWifi != next.allowWifi ||
            prev.allowCellular != next.allowCellular ||
            prev.onlyWhileCharging != next.onlyWhileCharging ||
            prev.instagramSessionId != next.instagramSessionId

    private fun startMainLoops() {
        val logStore = ServiceLocator.logStore(this)
        val preferences = ServiceLocator.preferences(this)
        val connectivity = ServiceLocator.connectivityMonitor(this)
        val apiClient = ServiceLocator.apiClient(this)
        val toolsManager = ServiceLocator.toolsManager(this)
        val updateCoordinator = ServiceLocator.updateCoordinator(this)
        val tracker = ServiceLocator.runtimeTracker()

        periodicUpdateJob = serviceScope.launch {
            runCatchingCancellable { toolsManager.ensureReady() }
            updateCoordinator.refreshToolsStatus()
            cachedToolsInfoRef.set(updateCoordinator.state.value.toolsVersionInfo)
            val settings = preferences.current()
            if (settings.autoUpdateTools || settings.autoUpdateApp) {
                updateCoordinator.checkAndApplyUpdates(force = false, allowAppInstall = settings.autoUpdateApp)
                cachedToolsInfoRef.set(updateCoordinator.state.value.toolsVersionInfo)
            }
            while (isActive) {
                delay(UpdateCoordinator.UPDATE_CHECK_INTERVAL_MS)
                val latest = preferences.current()
                if (latest.autoUpdateTools || latest.autoUpdateApp) {
                    updateCoordinator.checkAndApplyUpdates(force = false, allowAppInstall = latest.autoUpdateApp)
                    cachedToolsInfoRef.set(updateCoordinator.state.value.toolsVersionInfo)
                }
            }
        }

        serviceScope.launch {
            updateCoordinator.state.collectLatest { state ->
                if (state.toolsVersionInfo.ready || state.toolsVersionInfo.ytdlpVersion != null) {
                    cachedToolsInfoRef.set(state.toolsVersionInfo)
                }
            }
        }

        mainLoopJob = serviceScope.launch {
            startupStateReady.await()
            orphanReapReady.await()
            runCatchingCancellable { toolsManager.ensureReady() }
                .onFailure {
                    logStore.warn("YTDLP", "Initial tool setup warning: ${it.message}")
                }
            if (cachedToolsInfoRef.get() == null) {
                runCatchingCancellable { toolsManager.getToolsVersions() }.getOrNull()?.let {
                    cachedToolsInfoRef.set(it)
                }
            }

            var consecutiveErrors = 0
            var authFailures = 0
            var consecutiveShortIdlePolls = 0

            while (isActive) {
                val settings = latestSettingsRef.get() ?: preferences.current().also {
                    latestSettingsRef.compareAndSet(null, it)
                }
                val serializer = commandSerializer
                val currentStartId = serializer?.latestStartId ?: 0
                if (
                    NodeServicePolicy.shouldStopOnStickyRestart(settings.serviceEnabled) &&
                    activeTasks.isEmpty() &&
                    currentStartId > 0 &&
                    serializer?.hasPendingStart() != true &&
                    serializer?.isStopSuperseded(currentStartId) != true
                ) {
                    if (stopSelfResult(currentStartId)) {
                        break
                    }
                    continue
                }
                val capacity = settings.preferredCapacity.coerceIn(1, 8)
                val resolveCapacity = min(8, max(4, capacity * 2))
                var activeJobs = 0
                var activeResolves = 0
                for (kind in activeTaskKinds.values) {
                    if (kind == "resolve") activeResolves += 1 else activeJobs += 1
                }
                val canAcceptJob = activeJobs < capacity
                val canAcceptResolve = activeResolves < resolveCapacity
                if (!canAcceptJob && !canAcceptResolve) {
                    withTimeoutOrNull(2_000L) { wakeSignal.receive() }
                    continue
                }
                val acceptKinds = when {
                    canAcceptJob && canAcceptResolve -> null
                    canAcceptResolve -> listOf("resolve")
                    else -> listOf("job")
                }

                val currentNet = connectivity.networkState.value
                val netState = if (currentNet.isConnected) currentNet else connectivity.refreshNow()
                val blocked = NodeServicePolicy.evaluateBlockingCondition(
                    isConfigured = settings.isConfigured,
                    isPaused = isPaused.get(),
                    networkState = netState,
                    allowWifi = settings.allowWifi,
                    allowCellular = settings.allowCellular,
                    onlyWhileCharging = settings.onlyWhileCharging,
                    isCharging = powerManager.isCharging,
                )

                if (blocked != null) {
                    consecutiveShortIdlePolls = 0
                    notifyServerDisconnectIfConnected(settings)
                    syncPowerLocks()
                    val activeState = if (activeTasks.isNotEmpty()) NodeServiceState.RUNNING_TASK else blocked
                    tracker.update {
                        it.copy(
                            serviceState = activeState,
                            isCharging = powerManager.isCharging,
                        )
                    }
                    refreshNotification()
                    withTimeoutOrNull(5_000L) { wakeSignal.receive() }
                    continue
                }

                if (ToolSwapDrainGate.shared.isDrainRequested()) {
                    withTimeoutOrNull(1_000L) { wakeSignal.receive() }
                    continue
                }

                disconnectController.cancelDeferredDisconnect()

                val toolsInfo = cachedToolsInfoRef.get()
                val activeProviders = settings.activeProviders()
                if (activeProviders.isEmpty()) {
                    tracker.update {
                        it.copy(
                            serviceState = NodeServiceState.UNCONFIGURED,
                            lastError = "Enable at least one provider in Settings",
                        )
                    }
                    refreshNotification()
                    withTimeoutOrNull(5_000L) { wakeSignal.receive() }
                    continue
                }

                if (!ToolSwapDrainGate.shared.tryBeginClaim()) {
                    withTimeoutOrNull(1_000L) { wakeSignal.receive() }
                    continue
                }

                tracker.update {
                    it.copy(
                        serviceState = if (activeTasks.isNotEmpty()) NodeServiceState.RUNNING_TASK else NodeServiceState.IDLE_POLLING,
                        isCharging = powerManager.isCharging,
                        lastError = null,
                    )
                }
                refreshNotification()

                val claimReq = ClaimRequest(
                    nodeId = settings.nodeId.ifBlank { "android-node" }.take(64),
                    providers = activeProviders,
                    capacity = capacity,
                    networkClass = "residential",
                    role = settings.nodeRole,
                    features = NodeServicePolicy.buildNodeFeatures(
                        instagramSessionId = settings.instagramSessionId,
                        instagramEnabled = "instagram" in activeProviders,
                    ),
                    transport = netState.transport.wireValueOrNull(),
                    appVersion = BuildConfig.VERSION_NAME.take(64),
                    ytdlpVersion = toolsInfo?.ytdlpVersion?.take(64),
                    ffmpegVersion = toolsInfo?.ffmpegVersion?.take(64),
                    platform = "android",
                    acceptKinds = acceptKinds,
                )

                val claimStartId = commandSerializer?.latestStartId ?: 0
                var claimHandedOff = false
                claimCancelledIntentionally.set(false)
                try {
                    val outcome = apiClient.claim(
                        baseUrl = settings.apiBaseUrl,
                        token = settings.nodeToken,
                        requestPayload = claimReq,
                        onActiveCall = { call -> activeClaimCall.set(call) },
                    )
                    disconnectController.markConnected()
                    consecutiveErrors = 0
                    authFailures = 0
                    val pollNow = System.currentTimeMillis()
                    tracker.update {
                        it.copy(
                            authFailureCount = 0,
                            lastError = null,
                            lastPollSuccessAtMs = pollNow,
                        )
                    }

                    when (outcome) {
                        is ClaimOutcome.NoTask -> {
                            ToolSwapDrainGate.shared.endClaim()
                            claimHandedOff = true
                            outcome.manifestHash?.let { hash ->
                                serviceScope.launch { updateCoordinator.onManifestHashObserved(hash) }
                            }
                            if (outcome.elapsedMs < NodeServicePolicy.IDLE_SLEEP_THRESHOLD_MS) {
                                consecutiveShortIdlePolls += 1
                                val sleepMs = NodeServicePolicy.computeShortIdleBackoffMs(
                                    elapsedMs = outcome.elapsedMs,
                                    consecutiveShortPolls = consecutiveShortIdlePolls,
                                )
                                if (sleepMs > 0L) {
                                    withTimeoutOrNull(sleepMs) { wakeSignal.receive() }
                                }
                            } else {
                                consecutiveShortIdlePolls = 0
                            }
                        }

                        is ClaimOutcome.Task -> {
                            consecutiveShortIdlePolls = 0
                            outcome.manifestHash?.let { hash ->
                                serviceScope.launch { updateCoordinator.onManifestHashObserved(hash) }
                            }
                            claimHandedOff = taskExecutor.launchTask(outcome.task, settings, fromActiveClaim = true)
                        }
                    }
                } catch (cancelled: CancellationException) {
                    if (!isActive) throw cancelled
                    logStore.debug("NET", "Claim poll interrupted; re-evaluating connection")
                } catch (authError: FatalAuthException) {
                    consecutiveShortIdlePolls = 0
                    disconnectController.markDisconnectedIfIdle()
                    authFailures += 1
                    val authMessage = if (authError.statusCode == 403) {
                        "Node ID \"${settings.nodeId}\" rejected (HTTP 403). Match Node ID to SERA_EXTRACTION_NODE_TOKENS."
                    } else {
                        "Authentication rejected (${authError.statusCode}). Verify Node Token."
                    }
                    logStore.error("NODE", "$authMessage (failure $authFailures/${NodeServicePolicy.MAX_AUTH_FAILURES})")
                    tracker.update {
                        it.copy(
                            serviceState = NodeServiceState.AUTH_ERROR,
                            authFailureCount = authFailures,
                            lastError = authMessage,
                        )
                    }
                    refreshNotification(immediate = true)
                    if (authFailures >= NodeServicePolicy.MAX_AUTH_FAILURES) {
                        val activeSerializer = commandSerializer
                        if (
                            claimStartId > 0 &&
                            activeSerializer?.hasPendingStart() != true &&
                            activeSerializer?.isStopSuperseded(claimStartId) != true
                        ) {
                            logStore.error("NODE", "Stopping node after repeated authentication rejections")
                            stoppedDueToAuthError.set(true)
                            preferences.setServiceEnabled(enabled = false, explicitStop = false)
                            latestSettingsRef.updateAndGet {
                                it?.copy(serviceEnabled = false, userExplicitlyStopped = false, servicePaused = false)
                            }
                            if (stopSelfResult(claimStartId)) {
                                break
                            }
                        }
                    }
                    withTimeoutOrNull(NodeServicePolicy.AUTH_BACKOFF_MS) { wakeSignal.receive() }
                } catch (error: Exception) {
                    if (NodeServicePolicy.isIntentionalClaimCancel(claimCancelledIntentionally.getAndSet(false), error)) {
                        logStore.debug("NET", "Claim poll interrupted; re-evaluating connection")
                        continue
                    }
                    consecutiveShortIdlePolls = 0
                    consecutiveErrors += 1
                    val retryAfterSeconds = (error as? ApiStatusException)
                        ?.takeIf { it.statusCode == 429 }
                        ?.retryAfterSeconds
                    val backoffMs = NodeServicePolicy.computeClaimRetryBackoffMs(
                        consecutiveErrors = consecutiveErrors,
                        retryAfterSeconds = retryAfterSeconds,
                    )
                    val formattedError = SeraNodeApiClient.formatConnectionError(
                        error,
                        settings.apiBaseUrl.toHttpUrlOrNull(),
                    )
                    logStore.warn("NODE", "Claim error ($formattedError); retrying in ${backoffMs / 1000}s")
                    tracker.update {
                        it.copy(
                            serviceState = if (activeTasks.isNotEmpty()) NodeServiceState.RUNNING_TASK else NodeServiceState.RECONNECTING,
                            lastError = formattedError,
                        )
                    }
                    refreshNotification()
                    withTimeoutOrNull(backoffMs) { wakeSignal.receive() }
                } finally {
                    activeClaimCall.set(null)
                    claimCancelledIntentionally.set(false)
                    if (!claimHandedOff) {
                        ToolSwapDrainGate.shared.endClaim()
                    }
                }
            }
        }
    }

    private fun refreshNotification(immediate: Boolean = false) {
        val now = System.currentTimeMillis()
        synchronized(notificationLock) {
            val elapsed = now - lastNotificationAtMs
            if (immediate || elapsed >= NOTIFICATION_THROTTLE_MS) {
                notificationRefreshJob?.cancel()
                notificationRefreshJob = null
                lastNotificationAtMs = now
                postNotificationNow()
            } else if (notificationRefreshJob == null || notificationRefreshJob?.isActive != true) {
                val waitMs = (NOTIFICATION_THROTTLE_MS - elapsed).coerceAtLeast(50L)
                notificationRefreshJob = serviceScope.launch {
                    delay(waitMs)
                    synchronized(notificationLock) {
                        lastNotificationAtMs = System.currentTimeMillis()
                        notificationRefreshJob = null
                        postNotificationNow()
                    }
                }
            }
        }
    }

    private fun postNotificationNow() {
        val tracker = ServiceLocator.runtimeTracker()
        val settings = latestSettingsRef.get()
        val total = settings?.completedTasksCount ?: 0L
        val role = settings?.nodeRole ?: NodeRole.BACKUP
        ServiceLocator.notificationManager(this)
            .updateStatusNotification(tracker.snapshot.value, total, isPaused.get(), role)
    }

    private fun signalLoopWake() {
        wakeSignal.trySend(Unit)
    }

    private suspend fun notifyServerDisconnectIfConnected(
        settings: NodeSettings?,
        forceImmediate: Boolean = false,
    ) {
        val shouldDisconnectNow = if (forceImmediate) {
            disconnectController.shouldDisconnectNowOnStop()
        } else {
            disconnectController.shouldDisconnectNowOnPauseOrBlock()
        }
        if (!shouldDisconnectNow) return
        sendServerDisconnect(settings)
    }

    private suspend fun sendServerDisconnect(settings: NodeSettings?) {
        val current = settings ?: latestSettingsRef.get() ?: return
        if (!current.isConfigured) return
        val apiClient = ServiceLocator.apiClient(this)
        val nodeId = current.nodeId.trim().ifBlank { "android-node" }.take(64)
        withTimeoutOrNull(3_000L) {
            runCatchingCancellable {
                apiClient.disconnect(current.apiBaseUrl, current.nodeToken, nodeId)
            }
        }
    }

    private fun syncPowerLocks() {
        if (!::powerManager.isInitialized) return
        powerManager.syncPowerLocks(
            hasActiveWork = activeTasks.isNotEmpty(),
            networkState = ServiceLocator.connectivityMonitor(this).networkState.value,
        )
    }

    companion object {
        const val ACTION_START = "dev.sera.node.action.START"
        const val ACTION_STOP = "dev.sera.node.action.STOP"
        const val ACTION_PAUSE = "dev.sera.node.action.PAUSE"
        const val ACTION_RESUME = "dev.sera.node.action.RESUME"
        const val ACTION_CHECK_UPDATES = "dev.sera.node.action.CHECK_UPDATES"
        internal const val WAKE_LOCK_RENEW_INTERVAL_MS = 10L * 60L * 1000L
        private const val NOTIFICATION_THROTTLE_MS = 500L

        fun start(context: Context) {
            val intent = Intent(context.applicationContext, NodeForegroundService::class.java).apply {
                action = ACTION_START
            }
            ContextCompat.startForegroundService(context.applicationContext, intent)
        }

        fun stop(context: Context) {
            val appContext = context.applicationContext
            val serviceIntent = Intent(appContext, NodeForegroundService::class.java)
            if (!ServiceLocator.runtimeTracker().snapshot.value.isServiceRunning) {
                runCatching { appContext.stopService(serviceIntent) }
                return
            }
            val stopIntent = Intent(appContext, NodeForegroundService::class.java).apply {
                action = ACTION_STOP
            }
            runCatching {
                ContextCompat.startForegroundService(appContext, stopIntent)
            }.onFailure {
                runCatching { appContext.stopService(serviceIntent) }
            }
        }

        fun pause(context: Context) {
            if (!ServiceLocator.runtimeTracker().snapshot.value.isServiceRunning) return
            val intent = Intent(context.applicationContext, NodeForegroundService::class.java).apply {
                action = ACTION_PAUSE
            }
            runCatching { ContextCompat.startForegroundService(context.applicationContext, intent) }
        }

        fun resume(context: Context) {
            if (!ServiceLocator.runtimeTracker().snapshot.value.isServiceRunning) return
            val intent = Intent(context.applicationContext, NodeForegroundService::class.java).apply {
                action = ACTION_RESUME
            }
            runCatching { ContextCompat.startForegroundService(context.applicationContext, intent) }
        }
    }
}
