package dev.sera.node.service

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import kotlin.math.max

internal data class ServiceCommand(
    val action: String?,
    val startId: Int,
)

internal class SupersededStopCancellationException : CancellationException("Stop superseded by start")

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
