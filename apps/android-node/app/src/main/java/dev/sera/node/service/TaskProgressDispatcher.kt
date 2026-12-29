package dev.sera.node.service

import dev.sera.node.model.TaskProgress
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference
import kotlin.math.max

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
