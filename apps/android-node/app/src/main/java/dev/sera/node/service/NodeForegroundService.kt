package dev.sera.node.service

import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.net.wifi.WifiManager
import android.os.BatteryManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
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
import dev.sera.node.data.TaskActivityStore
import dev.sera.node.data.TaskCancelledException
import dev.sera.node.data.UploadOffsetMismatchException
import dev.sera.node.extractor.ToolSwapDrainGate
import dev.sera.node.extractor.runCatchingCancellable
import dev.sera.node.model.ClaimRequest
import dev.sera.node.model.FailedRequest
import dev.sera.node.model.NetworkTransport
import dev.sera.node.model.NodeRole
import dev.sera.node.model.ProducedFile
import dev.sera.node.model.ProgressRequest
import dev.sera.node.model.RemoteTask
import dev.sera.node.model.TaskExecutionOutcome
import dev.sera.node.model.TaskProgress
import dev.sera.node.model.isValidTaskId
import dev.sera.node.updater.UpdateCoordinator
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import okhttp3.Call
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import java.io.File
import java.io.IOException
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference
import kotlin.math.max

internal data class ServiceCommand(
    val action: String?,
    val startId: Int,
)

internal class SupersededStopCancellationException : CancellationException("Stop superseded by start")

internal class DisconnectDrainController {
    private val lock = Any()
    private var connected = false
    private var pendingDisconnect = false
    private val activeTaskIds = LinkedHashSet<String>()

    fun markConnected() {
        synchronized(lock) {
            connected = true
            pendingDisconnect = false
        }
    }

    fun cancelDeferredDisconnect() {
        synchronized(lock) {
            pendingDisconnect = false
        }
    }

    fun onTaskStarted(taskId: String) {
        synchronized(lock) {
            activeTaskIds.add(taskId)
        }
    }

    fun shouldDisconnectNowOnPauseOrBlock(): Boolean = synchronized(lock) {
        if (!connected) {
            pendingDisconnect = false
            false
        } else if (activeTaskIds.isEmpty()) {
            pendingDisconnect = false
            connected = false
            true
        } else {
            pendingDisconnect = true
            false
        }
    }

    fun shouldDisconnectNowOnStop(): Boolean = synchronized(lock) {
        pendingDisconnect = false
        if (connected) {
            connected = false
            true
        } else {
            false
        }
    }

    fun onTaskFinished(taskId: String): Boolean = synchronized(lock) {
        activeTaskIds.remove(taskId)
        if (activeTaskIds.isEmpty() && pendingDisconnect && connected) {
            pendingDisconnect = false
            connected = false
            true
        } else {
            false
        }
    }

    fun hasPendingDisconnect(): Boolean = synchronized(lock) { pendingDisconnect }

    fun isConnected(): Boolean = synchronized(lock) { connected }

    fun markDisconnectedIfIdle() {
        synchronized(lock) {
            if (activeTaskIds.isEmpty()) {
                connected = false
                pendingDisconnect = false
            }
        }
    }

    fun reset() {
        synchronized(lock) {
            connected = false
            pendingDisconnect = false
            activeTaskIds.clear()
        }
    }
}

internal class WakeLockRenewalTracker(
    private val renewIntervalMs: Long = NodeForegroundService.WAKE_LOCK_RENEW_INTERVAL_MS,
) {
    private val lastRenewAtMs = AtomicLong(0L)

    fun shouldRenew(hasActiveTasks: Boolean, nowMs: Long): Boolean {
        if (!hasActiveTasks) return false
        val last = lastRenewAtMs.get()
        return last <= 0L || nowMs - last >= renewIntervalMs
    }

    fun recordSynced(hasActiveTasks: Boolean, nowMs: Long) {
        if (hasActiveTasks) {
            lastRenewAtMs.set(nowMs)
        } else {
            lastRenewAtMs.set(0L)
        }
    }

    fun reset() {
        lastRenewAtMs.set(0L)
    }
}

internal class TaskProgressDispatcher(
    private val scope: CoroutineScope,
    private val activeTaskCountProvider: () -> Int,
    private val progressBackoffUntilMs: AtomicLong,
    private val nowMsProvider: () -> Long = System::currentTimeMillis,
    private val onHeartbeatTick: (Long) -> Unit = {},
    private val onLocalUpdate: (TaskProgress) -> Unit = {},
    private val onServerCancelled: () -> Unit = {},
    private val pushRemote: suspend (TaskProgress) -> Boolean,
) {
    private val currentProgress = AtomicReference(TaskProgress(percent = 0.0, step = "Working"))
    private val lastProgressSentAt = AtomicLong(Long.MIN_VALUE / 4L)
    private val urgentPending = AtomicBoolean(false)
    private val progressInFlight = AtomicBoolean(false)
    private val cancelledByServer = AtomicBoolean(false)
    private val urgentProgressSignal = Channel<Unit>(Channel.CONFLATED)
    private var heartbeatJob: Job? = null

    fun isCancelledByServer(): Boolean = cancelledByServer.get()

    fun start() {
        if (heartbeatJob != null) return
        heartbeatJob = scope.launch {
            while (isActive && !cancelledByServer.get()) {
                val throttleMs = NodeServicePolicy.effectiveProgressThrottleMs(activeTaskCountProvider())
                val heartbeatMs = max(NodeServicePolicy.PROGRESS_HEARTBEAT_MS, throttleMs)
                val received = withTimeoutOrNull(heartbeatMs) {
                    urgentProgressSignal.receiveCatching()
                }
                if (received != null && received.isClosed) break
                val signaled = received?.isSuccess == true
                val now = nowMsProvider()
                onHeartbeatTick(now)
                if (cancelledByServer.get()) break
                if (now < progressBackoffUntilMs.get()) continue
                val isUrgent = urgentPending.getAndSet(false)
                val elapsed = now - lastProgressSentAt.get()
                val shouldPush = isUrgent ||
                    (signaled && elapsed >= throttleMs) ||
                    elapsed >= heartbeatMs
                if (shouldPush) {
                    if (!pushSnapshot(now)) break
                }
            }
        }
    }

    fun onProgress(update: TaskProgress): Boolean {
        if (cancelledByServer.get()) return false
        val previous = currentProgress.getAndSet(update)
        onLocalUpdate(update)
        val stepChanged = previous.step != update.step
        val now = nowMsProvider()
        val throttleMs = NodeServicePolicy.effectiveProgressThrottleMs(activeTaskCountProvider())
        if (stepChanged) {
            urgentPending.set(true)
            urgentProgressSignal.trySend(Unit)
        } else if (now - lastProgressSentAt.get() >= throttleMs) {
            urgentProgressSignal.trySend(Unit)
        }
        return !cancelledByServer.get()
    }

    fun recordUploadProgress(update: TaskProgress) {
        if (cancelledByServer.get()) return
        val previous = currentProgress.getAndSet(update)
        val stepChanged = previous.step != update.step
        val now = nowMsProvider()
        val throttleMs = NodeServicePolicy.effectiveProgressThrottleMs(activeTaskCountProvider())
        if (stepChanged) {
            urgentPending.set(true)
            urgentProgressSignal.trySend(Unit)
        } else if (now - lastProgressSentAt.get() >= throttleMs) {
            urgentProgressSignal.trySend(Unit)
        }
    }

    private suspend fun pushSnapshot(now: Long): Boolean {
        if (cancelledByServer.get()) return false
        if (now < progressBackoffUntilMs.get()) return true
        if (!progressInFlight.compareAndSet(false, true)) return true
        return try {
            lastProgressSentAt.set(now)
            val snapshot = currentProgress.get()
            val keepGoing = pushRemote(snapshot)
            if (!keepGoing) {
                cancelledByServer.set(true)
                onServerCancelled()
            }
            keepGoing
        } finally {
            progressInFlight.set(false)
        }
    }

    fun stop() {
        heartbeatJob?.cancel()
        heartbeatJob = null
        urgentProgressSignal.close()
    }
}

internal class ServiceCommandSerializer(
    scope: CoroutineScope,
    private val handler: suspend (ServiceCommand, isStopSuperseded: (Int) -> Boolean) -> Unit,
) {
    private val commands = Channel<ServiceCommand>(Channel.UNLIMITED)
    private val latestStartIdRef = AtomicInteger(0)
    private val latestStartActionIdRef = AtomicInteger(0)
    private val pendingStartCount = AtomicInteger(0)
    private val activeStopJob = AtomicReference<Job?>(null)
    private val consumerJob: Job

    val latestStartId: Int
        get() = latestStartIdRef.get()

    init {
        consumerJob = scope.launch {
            for (command in commands) {
                val isStopCandidate = command.action == NodeForegroundService.ACTION_STOP ||
                    command.action !in NON_STOP_ACTIONS
                if (isStopCandidate) {
                    if (isStopSuperseded(command.startId)) continue
                    val stopJob = launch {
                        try {
                            handler(command, ::isStopSuperseded)
                        } catch (cancelled: CancellationException) {
                            throw cancelled
                        } catch (_: Throwable) {
                        }
                    }
                    activeStopJob.set(stopJob)
                    if (isStopSuperseded(command.startId)) {
                        stopJob.cancel(SupersededStopCancellationException())
                    }
                    try {
                        stopJob.join()
                    } finally {
                        activeStopJob.compareAndSet(stopJob, null)
                    }
                } else {
                    try {
                        handler(command, ::isStopSuperseded)
                    } catch (cancelled: CancellationException) {
                        if (!isActive) throw cancelled
                    } catch (_: Throwable) {
                    } finally {
                        if (command.action == NodeForegroundService.ACTION_START) {
                            pendingStartCount.updateAndGet { prev -> max(0, prev - 1) }
                        }
                    }
                }
            }
        }
    }

    fun isStopSuperseded(startId: Int): Boolean = latestStartActionIdRef.get() > startId

    fun hasPendingStart(): Boolean = pendingStartCount.get() > 0

    fun enqueue(action: String?, startId: Int) {
        latestStartIdRef.updateAndGet { prev -> max(prev, startId) }
        if (action == NodeForegroundService.ACTION_START) {
            pendingStartCount.incrementAndGet()
            latestStartActionIdRef.updateAndGet { prev -> max(prev, startId) }
            activeStopJob.get()?.cancel(SupersededStopCancellationException())
        }
        commands.trySend(ServiceCommand(action = action, startId = startId))
    }

    fun close() {
        activeStopJob.get()?.cancel(SupersededStopCancellationException())
        commands.close()
        consumerJob.cancel()
    }

    private companion object {
        val NON_STOP_ACTIONS = setOf(
            NodeForegroundService.ACTION_START,
            NodeForegroundService.ACTION_PAUSE,
            NodeForegroundService.ACTION_RESUME,
            NodeForegroundService.ACTION_CHECK_UPDATES,
        )
    }
}

class NodeForegroundService : Service() {
    private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private val isPaused = AtomicBoolean(false)
    private val isCharging = AtomicBoolean(false)
    private val stoppedDueToAuthError = AtomicBoolean(false)
    private val disconnectController = DisconnectDrainController()
    private val wakeLockRenewalTracker = WakeLockRenewalTracker()
    private val startupStateReady = CompletableDeferred<Unit>()
    private var orphanReapReady: CompletableDeferred<Unit> = CompletableDeferred<Unit>().apply { complete(Unit) }
    private var commandSerializer: ServiceCommandSerializer? = null
    private val progressBackoffUntilMs = AtomicLong(0L)
    private val progressBackoffMs = AtomicLong(0L)
    private val lastRateLimitLogAtMs = AtomicLong(0L)
    private val latestSettingsRef = AtomicReference<NodeSettings?>(null)
    private val activeClaimCall = AtomicReference<Call?>(null)
    private val claimCancelledIntentionally = AtomicBoolean(false)
    private val activeTasks = ConcurrentHashMap<String, Job>()
    private val wakeSignal = Channel<Unit>(Channel.CONFLATED)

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

    private val powerLock = Any()
    private val notificationLock = Any()
    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null
    private var lastNotificationAtMs = 0L
    private var notificationRefreshJob: Job? = null
    private var mainLoopJob: Job? = null
    private var periodicUpdateJob: Job? = null
    private var batteryReceiverRegistered = false

    private val batteryReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            refreshChargingState(intent)
            if (!isCharging.get() && latestSettingsRef.get()?.onlyWhileCharging == true) {
                cancelActiveClaim()
            }
            signalLoopWake()
        }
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

        ServiceLocator.connectivityMonitor(this).start()
        registerBatteryObserver()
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
        ToolSwapDrainGate.shared.clearActiveWork()
        disconnectController.reset()
        unregisterBatteryObserver()
        releaseAllPowerLocks()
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
            val settings = preferences.current()
            if (settings.autoUpdateTools || settings.autoUpdateApp) {
                updateCoordinator.checkAndApplyUpdates(force = false, allowAppInstall = settings.autoUpdateApp)
            }
            while (isActive) {
                delay(UpdateCoordinator.UPDATE_CHECK_INTERVAL_MS)
                val latest = preferences.current()
                if (latest.autoUpdateTools || latest.autoUpdateApp) {
                    updateCoordinator.checkAndApplyUpdates(force = false, allowAppInstall = latest.autoUpdateApp)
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

            var consecutiveErrors = 0
            var authFailures = 0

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
                if (activeTasks.size >= capacity) {
                    withTimeoutOrNull(2_000L) { wakeSignal.receive() }
                    continue
                }

                val netState = connectivity.refreshNow()
                val blocked = NodeServicePolicy.evaluateBlockingCondition(
                    isConfigured = settings.isConfigured,
                    isPaused = isPaused.get(),
                    networkState = netState,
                    allowWifi = settings.allowWifi,
                    allowCellular = settings.allowCellular,
                    onlyWhileCharging = settings.onlyWhileCharging,
                    isCharging = isCharging.get(),
                )

                if (blocked != null) {
                    notifyServerDisconnectIfConnected(settings)
                    syncPowerLocks()
                    val activeState = if (activeTasks.isNotEmpty()) NodeServiceState.RUNNING_TASK else blocked
                    tracker.update {
                        it.copy(
                            serviceState = activeState,
                            isCharging = isCharging.get(),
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

                val toolsInfo = runCatchingCancellable { toolsManager.getToolsVersions() }.getOrNull()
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
                        isCharging = isCharging.get(),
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
                            val sleepMs = NodeServicePolicy.shouldIdleSleepMs(outcome.elapsedMs)
                            if (sleepMs > 0L) {
                                withTimeoutOrNull(sleepMs) { wakeSignal.receive() }
                            }
                        }

                        is ClaimOutcome.Task -> {
                            outcome.manifestHash?.let { hash ->
                                serviceScope.launch { updateCoordinator.onManifestHashObserved(hash) }
                            }
                            claimHandedOff = launchTaskExecution(outcome.task, settings, fromActiveClaim = true)
                        }
                    }
                } catch (cancelled: CancellationException) {
                    if (!isActive) throw cancelled
                    logStore.debug("NET", "Claim poll interrupted; re-evaluating connection")
                } catch (authError: FatalAuthException) {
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

    private fun launchTaskExecution(
        task: RemoteTask,
        settings: NodeSettings,
        fromActiveClaim: Boolean = false,
    ): Boolean {
        val logStore = ServiceLocator.logStore(this)
        if (!isValidTaskId(task.id)) {
            logStore.error("NODE", "Rejected task with invalid id: ${task.id.take(16)}")
            return false
        }
        val workBase = File(cacheDir, "work").canonicalFile
        val workRoot = File(workBase, task.id).canonicalFile
        val basePrefix = workBase.path.trimEnd(File.separatorChar) + File.separatorChar
        if (!workRoot.path.startsWith(basePrefix)) {
            logStore.error("NODE", "Rejected unsafe workspace path for task ${task.id.take(16)}")
            return false
        }

        val tracker = ServiceLocator.runtimeTracker()
        val apiClient = ServiceLocator.apiClient(this)
        val taskRunner = ServiceLocator.taskRunner(this)
        val preferences = ServiceLocator.preferences(this)
        val connectivity = ServiceLocator.connectivityMonitor(this)
        val activityStore = ServiceLocator.activityStore(this)

        val job = serviceScope.launch(start = CoroutineStart.LAZY) {
            val initialNet = connectivity.networkState.value
            val runtimeConfig = settings.toRuntimeConfig(
                workDirPath = workRoot.absolutePath,
                isMeteredNetwork = initialNet.isMetered || initialNet.transport == NetworkTransport.CELLULAR,
            )
            val taskStartedAtMs = System.currentTimeMillis()
            val requester = task.requester
            val originSuffix = TaskActivityStore.formatOriginSummary(
                ip = requester?.ip,
                place = requester?.place,
                countryCode = requester?.countryCode,
                ipLabels = activityStore.ipLabels.value,
            )?.let { " from $it" }.orEmpty()

            tracker.upsertTask(
                ActiveTaskInfo(
                    taskId = task.id,
                    kind = task.kind,
                    providerId = task.providerId,
                    step = "Working",
                    percent = 0.0,
                    requesterIp = requester?.ip,
                    requesterPlace = requester?.place,
                    requesterCountryCode = requester?.countryCode,
                ),
            )
            activityStore.recordLocalStarted(task, runtimeConfig.nodeId, taskStartedAtMs)
            tracker.update { it.copy(serviceState = NodeServiceState.RUNNING_TASK) }
            refreshNotification(immediate = true)
            logStore.info("NODE", "Claimed ${task.kind} task ${task.id.take(8)} (${task.providerId})$originSuffix")

            val selfJob = coroutineContext[Job]!!

            suspend fun pushProgressNow(update: TaskProgress): Boolean {
                val response = try {
                    val res = apiClient.reportProgress(
                        baseUrl = settings.apiBaseUrl,
                        token = settings.nodeToken,
                        taskId = task.id,
                        progress = ProgressRequest(
                            percent = update.percent.coerceIn(0.0, 100.0),
                            step = update.step.ifBlank { "Working" }.take(120),
                            bytesDownloaded = update.bytesDownloaded,
                            bytesTotal = update.bytesTotal,
                            speedBytesPerSecond = update.speedBytesPerSecond?.takeIf { it.isFinite() && it >= 0.0 },
                            etaSeconds = update.etaSeconds?.takeIf { it.isFinite() && it >= 0.0 },
                        ),
                    )
                    progressBackoffMs.set(0L)
                    progressBackoffUntilMs.set(0L)
                    res
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (statusError: ApiStatusException) {
                    if (statusError.statusCode == 429) {
                        val backoff = NodeServicePolicy.computeProgressRateLimitBackoffMs(
                            previousBackoffMs = progressBackoffMs.get(),
                            retryAfterSeconds = statusError.retryAfterSeconds,
                        )
                        progressBackoffMs.set(backoff)
                        val backoffNow = System.currentTimeMillis()
                        progressBackoffUntilMs.set(backoffNow + backoff)
                        val prevLog = lastRateLimitLogAtMs.get()
                        if (backoffNow - prevLog >= 10_000L && lastRateLimitLogAtMs.compareAndSet(prevLog, backoffNow)) {
                            logStore.warn("NODE", "Progress rate-limited (HTTP 429); backing off ${backoff / 1000}s")
                        }
                    }
                    null
                } catch (_: Throwable) {
                    null
                }

                if (response?.cancelled == true) {
                    logStore.warn("NODE", "Server cancelled task ${task.id.take(8)}")
                    return false
                }
                return true
            }

            val progressDispatcher = TaskProgressDispatcher(
                scope = this,
                activeTaskCountProvider = { activeTasks.size },
                progressBackoffUntilMs = progressBackoffUntilMs,
                onHeartbeatTick = { now ->
                    if (wakeLockRenewalTracker.shouldRenew(activeTasks.isNotEmpty(), now)) {
                        syncPowerLocks()
                    }
                },
                onLocalUpdate = { update ->
                    tracker.upsertTask(
                        ActiveTaskInfo(
                            taskId = task.id,
                            kind = task.kind,
                            providerId = task.providerId,
                            step = update.step,
                            percent = update.percent,
                            bytesDownloaded = update.bytesDownloaded,
                            bytesTotal = update.bytesTotal,
                            speedBytesPerSecond = update.speedBytesPerSecond,
                            etaSeconds = update.etaSeconds,
                            requesterIp = requester?.ip,
                            requesterPlace = requester?.place,
                            requesterCountryCode = requester?.countryCode,
                        ),
                    )
                    refreshNotification()
                },
                onServerCancelled = {
                    selfJob.cancel(CancellationException("Server cancelled task"))
                },
                pushRemote = ::pushProgressNow,
            )
            progressDispatcher.start()

            val onProgress: suspend (TaskProgress) -> Boolean = { update ->
                progressDispatcher.onProgress(update)
            }

            try {
                val hotConfig = (latestSettingsRef.get() ?: preferences.current()).cachedProviderHotConfig
                when (val outcome = taskRunner.executeTask(task, runtimeConfig, hotConfig, onProgress)) {
                    is TaskExecutionOutcome.Resolved -> {
                        if (progressDispatcher.isCancelledByServer()) throw TaskCancelledException()
                        progressDispatcher.stop()
                        retryTransientFinalize("submitResolved", task.id, logStore) {
                            apiClient.submitResolved(
                                baseUrl = settings.apiBaseUrl,
                                token = settings.nodeToken,
                                taskId = task.id,
                                media = outcome.media,
                            )
                        }
                        preferences.recordTaskCompleted()
                        tracker.update { it.copy(completedTasksSession = it.completedTasksSession + 1L) }
                        activityStore.recordLocalFinished(
                            task = task,
                            nodeId = runtimeConfig.nodeId,
                            status = TaskActivityStore.STATUS_SUCCEEDED,
                            durationMs = System.currentTimeMillis() - taskStartedAtMs,
                        )
                        logStore.info("NODE", "Completed resolve task ${task.id.take(8)} (${outcome.media.items.size} items)$originSuffix")
                    }

                    is TaskExecutionOutcome.JobFiles -> {
                        try {
                            val totalBytes = outcome.files.sumOf { it.sizeBytes }
                            val uploadedCounter = AtomicLong(0L)
                            val uploadStartedNs = System.nanoTime()
                            val lastUploadUiAtMs = AtomicLong(0L)
                            onProgress(TaskProgress(85.0, "Uploading", 0L, totalBytes))

                            val semaphore = Semaphore(
                                NodeServicePolicy.uploadConcurrencyFor(connectivity.networkState.value),
                            )
                            coroutineScope {
                                outcome.files.map { produced ->
                                    async {
                                        semaphore.withPermit {
                                            uploadFileWithRetry(
                                                settings = settings,
                                                taskId = task.id,
                                                produced = produced,
                                                apiClient = apiClient,
                                                connectivity = connectivity,
                                                logStore = logStore,
                                                isCancelled = { progressDispatcher.isCancelledByServer() },
                                            ) { delta ->
                                                val totalUploaded = uploadedCounter.addAndGet(delta).coerceAtLeast(0L)
                                                val frac = if (totalBytes > 0L) {
                                                    (totalUploaded.toDouble() / totalBytes.toDouble()).coerceIn(0.0, 1.0)
                                                } else {
                                                    1.0
                                                }
                                                val pct = (85.0 + frac * 14.0).coerceIn(85.0, 99.0)
                                                val elapsedSec = (System.nanoTime() - uploadStartedNs) / 1_000_000_000.0
                                                val speed = if (elapsedSec > 0.25 && totalUploaded > 0L) {
                                                    totalUploaded.toDouble() / elapsedSec
                                                } else {
                                                    null
                                                }
                                                val eta = if (speed != null && speed > 0.0 && totalBytes > totalUploaded) {
                                                    (totalBytes - totalUploaded).toDouble() / speed
                                                } else {
                                                    null
                                                }
                                                progressDispatcher.recordUploadProgress(
                                                    TaskProgress(
                                                        percent = pct,
                                                        step = "Uploading",
                                                        bytesDownloaded = totalUploaded,
                                                        bytesTotal = totalBytes,
                                                        speedBytesPerSecond = speed,
                                                        etaSeconds = eta,
                                                    ),
                                                )

                                                val nowMs = System.currentTimeMillis()
                                                val prevUi = lastUploadUiAtMs.get()
                                                if (nowMs - prevUi >= UPLOAD_UI_THROTTLE_MS && lastUploadUiAtMs.compareAndSet(prevUi, nowMs)) {
                                                    tracker.upsertTask(
                                                        ActiveTaskInfo(
                                                            taskId = task.id,
                                                            kind = task.kind,
                                                            providerId = task.providerId,
                                                            step = "Uploading",
                                                            percent = pct,
                                                            bytesDownloaded = totalUploaded,
                                                            bytesTotal = totalBytes,
                                                            speedBytesPerSecond = speed,
                                                            etaSeconds = eta,
                                                            requesterIp = requester?.ip,
                                                            requesterPlace = requester?.place,
                                                            requesterCountryCode = requester?.countryCode,
                                                        ),
                                                    )
                                                    refreshNotification()
                                                }
                                            }
                                        }
                                    }
                                }.awaitAll()
                            }

                            if (progressDispatcher.isCancelledByServer()) throw TaskCancelledException()
                            progressDispatcher.stop()
                            retryTransientFinalize("completeTask", task.id, logStore) {
                                apiClient.completeTask(settings.apiBaseUrl, settings.nodeToken, task.id)
                            }
                            preferences.recordTaskCompleted()
                            tracker.update { it.copy(completedTasksSession = it.completedTasksSession + 1L) }
                            activityStore.recordLocalFinished(
                                task = task,
                                nodeId = runtimeConfig.nodeId,
                                status = TaskActivityStore.STATUS_SUCCEEDED,
                                durationMs = System.currentTimeMillis() - taskStartedAtMs,
                            )
                            logStore.info("NODE", "Completed job task ${task.id.take(8)} (${outcome.files.size} files)$originSuffix")
                        } finally {
                            outcome.cleanupDirPath?.let { path ->
                                withContext(NonCancellable + Dispatchers.IO) {
                                    runCatchingCancellable { File(path).deleteRecursively() }
                                }
                            }
                        }
                    }

                    is TaskExecutionOutcome.Failed -> {
                        progressDispatcher.stop()
                        logStore.warn("NODE", "Task ${task.id.take(8)} failed (${outcome.code}): ${outcome.message}$originSuffix")
                        activityStore.recordLocalFinished(
                            task = task,
                            nodeId = runtimeConfig.nodeId,
                            status = TaskActivityStore.STATUS_FAILED,
                            durationMs = System.currentTimeMillis() - taskStartedAtMs,
                            errorCode = outcome.code,
                            errorMessage = outcome.message,
                        )
                        withContext(NonCancellable) {
                            withTimeoutOrNull(3_000L) {
                                runCatchingCancellable {
                                    apiClient.failTask(
                                        baseUrl = settings.apiBaseUrl,
                                        token = settings.nodeToken,
                                        taskId = task.id,
                                        failure = FailedRequest(
                                            code = outcome.code,
                                            message = outcome.message?.take(500),
                                            detail = outcome.detail?.take(2_000),
                                        ),
                                    )
                                }
                            }
                            withTimeoutOrNull(3_000L) {
                                runCatchingCancellable { preferences.recordTaskFailed() }
                            }
                        }
                    }

                    is TaskExecutionOutcome.Cancelled -> {
                        progressDispatcher.stop()
                        logStore.info("NODE", "Task ${task.id.take(8)} cancelled$originSuffix")
                        activityStore.recordLocalFinished(
                            task = task,
                            nodeId = runtimeConfig.nodeId,
                            status = TaskActivityStore.STATUS_CANCELLED,
                            durationMs = System.currentTimeMillis() - taskStartedAtMs,
                        )
                        if (!progressDispatcher.isCancelledByServer()) {
                            withContext(NonCancellable) {
                                withTimeoutOrNull(3_000L) {
                                    runCatchingCancellable {
                                        apiClient.failTask(
                                            baseUrl = settings.apiBaseUrl,
                                            token = settings.nodeToken,
                                            taskId = task.id,
                                            failure = FailedRequest(
                                                code = "PROVIDER_UNAVAILABLE",
                                                message = "Extraction node stopped",
                                                detail = "android-node: stopped",
                                            ),
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
            } catch (cancelled: CancellationException) {
                progressDispatcher.stop()
                logStore.info("NODE", "Task ${task.id.take(8)} aborted$originSuffix")
                activityStore.recordLocalFinished(
                    task = task,
                    nodeId = runtimeConfig.nodeId,
                    status = TaskActivityStore.STATUS_CANCELLED,
                    durationMs = System.currentTimeMillis() - taskStartedAtMs,
                )
                if (!progressDispatcher.isCancelledByServer()) {
                    withContext(NonCancellable) {
                        withTimeoutOrNull(3_000L) {
                            runCatchingCancellable {
                                apiClient.failTask(
                                    baseUrl = settings.apiBaseUrl,
                                    token = settings.nodeToken,
                                    taskId = task.id,
                                    failure = FailedRequest(
                                        code = "PROVIDER_UNAVAILABLE",
                                        message = "Extraction node stopped",
                                        detail = "android-node: stopped",
                                    ),
                                )
                            }
                        }
                    }
                }
                throw cancelled
            } catch (_: TaskCancelledException) {
                logStore.info("NODE", "Task ${task.id.take(8)} cancelled during upload$originSuffix")
                activityStore.recordLocalFinished(
                    task = task,
                    nodeId = runtimeConfig.nodeId,
                    status = TaskActivityStore.STATUS_CANCELLED,
                    durationMs = System.currentTimeMillis() - taskStartedAtMs,
                )
            } catch (error: Exception) {
                progressDispatcher.stop()
                logStore.error("NODE", "Task ${task.id.take(8)} threw error: ${error.message}$originSuffix")
                activityStore.recordLocalFinished(
                    task = task,
                    nodeId = runtimeConfig.nodeId,
                    status = TaskActivityStore.STATUS_FAILED,
                    durationMs = System.currentTimeMillis() - taskStartedAtMs,
                    errorCode = "PROVIDER_UNAVAILABLE",
                    errorMessage = error.message ?: "Task failed",
                )
                withContext(NonCancellable) {
                    withTimeoutOrNull(3_000L) {
                        runCatchingCancellable {
                            apiClient.failTask(
                                baseUrl = settings.apiBaseUrl,
                                token = settings.nodeToken,
                                taskId = task.id,
                                failure = FailedRequest(
                                    code = "PROVIDER_UNAVAILABLE",
                                    message = (error.message ?: "Task failed").take(500),
                                    detail = error.javaClass.simpleName.take(2_000),
                                ),
                            )
                        }
                    }
                    withTimeoutOrNull(3_000L) {
                        runCatchingCancellable { preferences.recordTaskFailed() }
                    }
                }
            } finally {
                progressDispatcher.stop()
                withContext(NonCancellable + Dispatchers.IO) {
                    runCatchingCancellable { workRoot.deleteRecursively() }
                }
                tracker.removeTask(task.id)
                activeTasks.remove(task.id, selfJob)
                ToolSwapDrainGate.shared.onTaskFinished(task.id)
                val shouldSendDeferredDisconnect = disconnectController.onTaskFinished(task.id)
                if (shouldSendDeferredDisconnect) {
                    withContext(NonCancellable) {
                        sendServerDisconnect(latestSettingsRef.get())
                    }
                }
                syncPowerLocks()
                refreshNotification(immediate = true)
                signalLoopWake()
            }
        }

        if (activeTasks.putIfAbsent(task.id, job) != null) {
            return false
        }
        disconnectController.onTaskStarted(task.id)
        if (fromActiveClaim) {
            ToolSwapDrainGate.shared.promoteClaimToTask(task.id)
        } else {
            ToolSwapDrainGate.shared.onTaskStarted(task.id)
        }
        syncPowerLocks()
        job.start()
        signalLoopWake()
        return true
    }

    private suspend fun uploadFileWithRetry(
        settings: NodeSettings,
        taskId: String,
        produced: ProducedFile,
        apiClient: dev.sera.node.data.SeraNodeApiClient,
        connectivity: dev.sera.node.net.ConnectivityMonitor,
        logStore: dev.sera.node.data.NodeLogStore,
        isCancelled: () -> Boolean,
        onBytesDelta: (Long) -> Unit,
    ) {
        val file = File(produced.filePath)
        val fileSize = withContext(Dispatchers.IO) { file.length() }
        var lastError: Exception? = null
        var nextOffset = 0L
        var reportedUploaded = 0L

        for (attempt in 1..NodeServicePolicy.MAX_UPLOAD_RETRIES) {
            if (isCancelled()) throw TaskCancelledException()
            if (attempt > 1) {
                val status = runCatchingCancellable {
                    apiClient.queryFileStatus(settings.apiBaseUrl, settings.nodeToken, taskId, produced.name)
                }.getOrNull()
                if (status != null) {
                    if (status.complete) {
                        val remaining = fileSize - reportedUploaded
                        if (remaining > 0L) onBytesDelta(remaining)
                        return
                    }
                    val resumedOffset = NodeServicePolicy.resolveResumeUploadOffset(
                        exists = status.exists,
                        sizeBytes = status.sizeBytes,
                        fileSize = fileSize,
                    )
                    if (resumedOffset > 0L) {
                        nextOffset = resumedOffset
                        val deltaFix = nextOffset - reportedUploaded
                        if (deltaFix != 0L) {
                            onBytesDelta(deltaFix)
                            reportedUploaded += deltaFix
                        }
                    } else {
                        nextOffset = 0L
                        if (reportedUploaded != 0L) {
                            onBytesDelta(-reportedUploaded)
                            reportedUploaded = 0L
                        }
                    }
                }
            }

            try {
                apiClient.uploadFile(
                    baseUrl = settings.apiBaseUrl,
                    token = settings.nodeToken,
                    taskId = taskId,
                    file = file,
                    fileName = produced.name,
                    mimeType = produced.mimeType,
                    offsetBytes = nextOffset,
                    onBytesDelta = { delta ->
                        reportedUploaded += delta
                        onBytesDelta(delta)
                    },
                )
                return
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (mismatch: UploadOffsetMismatchException) {
                lastError = mismatch
                nextOffset = mismatch.receivedBytes.coerceIn(0L, fileSize)
                val deltaFix = nextOffset - reportedUploaded
                if (deltaFix != 0L) {
                    onBytesDelta(deltaFix)
                    reportedUploaded += deltaFix
                }
                if (attempt >= NodeServicePolicy.MAX_UPLOAD_RETRIES) throw mismatch
            } catch (error: Exception) {
                lastError = error
                if (!NodeServicePolicy.isRetryableUploadFailure(error) || attempt >= NodeServicePolicy.MAX_UPLOAD_RETRIES) {
                    throw error
                }
                logStore.warn(
                    "NET",
                    "Upload of ${produced.name} interrupted (attempt $attempt/${NodeServicePolicy.MAX_UPLOAD_RETRIES}): ${error.message}",
                )
                withTimeoutOrNull(20_000L) {
                    connectivity.awaitAllowedNetwork(
                        allowWifi = { latestSettingsRef.get()?.allowWifi ?: settings.allowWifi },
                        allowCellular = { latestSettingsRef.get()?.allowCellular ?: settings.allowCellular },
                    )
                }
                delay(1_000L * attempt)
            }
        }
        throw lastError ?: IllegalStateException("Upload failed")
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

    private fun registerBatteryObserver() {
        val filter = IntentFilter().apply {
            addAction(Intent.ACTION_BATTERY_CHANGED)
            addAction(Intent.ACTION_POWER_CONNECTED)
            addAction(Intent.ACTION_POWER_DISCONNECTED)
        }
        val sticky = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            registerReceiver(batteryReceiver, filter, RECEIVER_NOT_EXPORTED)
        } else {
            registerReceiver(batteryReceiver, filter)
        }
        batteryReceiverRegistered = true
        refreshChargingState(sticky)
    }

    private fun unregisterBatteryObserver() {
        if (batteryReceiverRegistered) {
            runCatching { unregisterReceiver(batteryReceiver) }
            batteryReceiverRegistered = false
        }
    }

    private suspend fun <T> retryTransientFinalize(
        operationName: String,
        taskId: String,
        logStore: dev.sera.node.data.NodeLogStore,
        block: suspend () -> T,
    ): T {
        val maxAttempts = 3
        var lastError: Exception? = null
        for (attempt in 1..maxAttempts) {
            try {
                return block()
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                lastError = error
                if (!NodeServicePolicy.isRetryableFinalizeFailure(error) || attempt >= maxAttempts) {
                    throw error
                }
                val retryAfterMs = (error as? ApiStatusException)
                    ?.takeIf { it.statusCode == 429 }
                    ?.retryAfterSeconds
                    ?.takeIf { it > 0L }
                    ?.let { (it * 1_000L).coerceIn(1_000L, 5_000L) }
                val delayMs = retryAfterMs ?: (1_000L * attempt)
                logStore.warn(
                    "NET",
                    "$operationName for task ${taskId.take(8)} failed (attempt $attempt/$maxAttempts): ${error.message}; retrying in ${delayMs}ms",
                )
                delay(delayMs)
            }
        }
        throw lastError ?: IllegalStateException("$operationName failed")
    }

    private fun refreshChargingState(intent: Intent?) {
        val batteryManager = getSystemService(Context.BATTERY_SERVICE) as BatteryManager
        val status = intent?.getIntExtra(BatteryManager.EXTRA_STATUS, -1) ?: -1
        val plugged = intent?.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0) ?: 0
        val chargingNow = batteryManager.isCharging ||
            status == BatteryManager.BATTERY_STATUS_CHARGING ||
            plugged != 0
        isCharging.set(chargingNow)
        ServiceLocator.runtimeTracker().update { it.copy(isCharging = chargingNow) }
    }

    private fun syncPowerLocks() {
        val hasActiveWork = activeTasks.isNotEmpty()
        val net = ServiceLocator.connectivityMonitor(this).networkState.value
        val needWifiLock = hasActiveWork && net.isConnected && net.transport == NetworkTransport.WIFI
        val nowMs = System.currentTimeMillis()
        synchronized(powerLock) {
            if (hasActiveWork) {
                acquireOrRenewWakeLockLocked()
            } else {
                releaseWakeLockLocked()
            }
            if (needWifiLock) {
                acquireWifiLockLocked()
            } else {
                releaseWifiLockLocked()
            }
            wakeLockRenewalTracker.recordSynced(hasActiveWork, nowMs)
        }
    }

    private fun releaseAllPowerLocks() {
        synchronized(powerLock) {
            releaseWifiLockLocked()
            releaseWakeLockLocked()
            wakeLockRenewalTracker.reset()
        }
    }

    private fun acquireOrRenewWakeLockLocked() {
        val lock = wakeLock ?: run {
            val powerManager = getSystemService(Context.POWER_SERVICE) as PowerManager
            powerManager.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "sera-node:worker").apply {
                setReferenceCounted(false)
            }.also { wakeLock = it }
        }
        runCatching { lock.acquire(WAKE_LOCK_TIMEOUT_MS) }
    }

    private fun releaseWakeLockLocked() {
        runCatching {
            if (wakeLock?.isHeld == true) {
                wakeLock?.release()
            }
        }
        wakeLock = null
    }

    private fun acquireWifiLockLocked() {
        val lock = wifiLock ?: run {
            val wifiManager = applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
            val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                WifiManager.WIFI_MODE_FULL_LOW_LATENCY
            } else {
                @Suppress("DEPRECATION")
                WifiManager.WIFI_MODE_FULL_HIGH_PERF
            }
            wifiManager.createWifiLock(mode, "sera-node:wifi").apply {
                setReferenceCounted(false)
            }.also { wifiLock = it }
        }
        if (!lock.isHeld) {
            runCatching { lock.acquire() }
        }
    }

    private fun releaseWifiLockLocked() {
        runCatching {
            if (wifiLock?.isHeld == true) {
                wifiLock?.release()
            }
        }
        wifiLock = null
    }

    companion object {
        const val ACTION_START = "dev.sera.node.action.START"
        const val ACTION_STOP = "dev.sera.node.action.STOP"
        const val ACTION_PAUSE = "dev.sera.node.action.PAUSE"
        const val ACTION_RESUME = "dev.sera.node.action.RESUME"
        const val ACTION_CHECK_UPDATES = "dev.sera.node.action.CHECK_UPDATES"
        private const val WAKE_LOCK_TIMEOUT_MS = 30L * 60L * 1000L
        internal const val WAKE_LOCK_RENEW_INTERVAL_MS = 10L * 60L * 1000L
        private const val NOTIFICATION_THROTTLE_MS = 500L
        private const val UPLOAD_UI_THROTTLE_MS = 300L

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
