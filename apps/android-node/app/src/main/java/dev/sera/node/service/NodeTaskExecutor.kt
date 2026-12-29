package dev.sera.node.service

import dev.sera.node.data.ApiStatusException
import dev.sera.node.data.NodeLogStore
import dev.sera.node.data.NodePreferences
import dev.sera.node.data.NodeSettings
import dev.sera.node.data.SeraNodeApiClient
import dev.sera.node.data.TaskActivityStore
import dev.sera.node.data.TaskCancelledException
import dev.sera.node.data.UploadOffsetMismatchException
import dev.sera.node.extractor.ToolSwapDrainGate
import dev.sera.node.extractor.runCatchingCancellable
import dev.sera.node.model.FailedRequest
import dev.sera.node.model.NetworkTransport
import dev.sera.node.model.NodeTaskRunner
import dev.sera.node.model.ProducedFile
import dev.sera.node.model.ProgressRequest
import dev.sera.node.model.RemoteTask
import dev.sera.node.model.TaskExecutionOutcome
import dev.sera.node.model.TaskProgress
import dev.sera.node.model.isValidTaskId
import dev.sera.node.net.ConnectivityMonitor
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import java.io.File
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference

internal class NodeTaskExecutor(
    private val serviceScope: CoroutineScope,
    private val cacheDir: File,
    private val latestSettingsRef: AtomicReference<NodeSettings?>,
    private val activeTasks: ConcurrentHashMap<String, Job>,
    private val activeTaskKinds: ConcurrentHashMap<String, String>,
    private val disconnectController: DisconnectDrainController,
    private val powerManager: NodePowerManager,
    private val tracker: NodeRuntimeTracker,
    private val apiClient: SeraNodeApiClient,
    private val taskRunner: NodeTaskRunner,
    private val preferences: NodePreferences,
    private val connectivity: ConnectivityMonitor,
    private val activityStore: TaskActivityStore,
    private val logStore: NodeLogStore,
    private val syncPowerLocks: () -> Unit,
    private val refreshNotification: (Boolean) -> Unit,
    private val signalLoopWake: () -> Unit,
    private val sendServerDisconnect: suspend (NodeSettings?) -> Unit,
) {
    private val progressBackoffUntilMs = AtomicLong(0L)
    private val progressBackoffMs = AtomicLong(0L)
    private val lastRateLimitLogAtMs = AtomicLong(0L)

    fun launchTask(
        task: RemoteTask,
        settings: NodeSettings,
        fromActiveClaim: Boolean = false,
    ): Boolean {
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

        val job = serviceScope.launch(start = CoroutineStart.LAZY) {
            val selfJob = coroutineContext[Job]
            executeClaimedTask(task, settings, workRoot, selfJob)
        }

        if (activeTasks.putIfAbsent(task.id, job) != null) {
            return false
        }
        activeTaskKinds[task.id] = task.kind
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

    private suspend fun CoroutineScope.executeClaimedTask(
        task: RemoteTask,
        settings: NodeSettings,
        workRoot: File,
        selfJob: Job?,
    ) {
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
        refreshNotification(true)
        logStore.info("NODE", "Claimed ${task.kind} task ${task.id.take(8)} (${task.providerId})$originSuffix")

        val progressDispatcher = TaskProgressDispatcher(
            scope = this,
            activeTaskCountProvider = { activeTasks.size },
            progressBackoffUntilMs = progressBackoffUntilMs,
            onHeartbeatTick = { now ->
                if (powerManager.shouldRenewWakeLock(activeTasks.isNotEmpty(), now)) {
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
                refreshNotification(false)
            },
            onServerCancelled = {
                selfJob?.cancel(CancellationException("Server cancelled task"))
            },
            pushRemote = { update -> pushProgressNow(settings, task.id, update) },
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
                    retryTransientFinalize("submitResolved", task.id) {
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
                    uploadAndCompleteJob(
                        task = task,
                        settings = settings,
                        nodeId = runtimeConfig.nodeId,
                        outcome = outcome,
                        taskStartedAtMs = taskStartedAtMs,
                        originSuffix = originSuffix,
                        progressDispatcher = progressDispatcher,
                        onProgress = onProgress,
                    )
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
                    reportFailureBestEffort(
                        settings = settings,
                        taskId = task.id,
                        code = outcome.code,
                        message = outcome.message,
                        detail = outcome.detail,
                        recordFailedCount = true,
                    )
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
                        reportFailureBestEffort(
                            settings = settings,
                            taskId = task.id,
                            code = "PROVIDER_UNAVAILABLE",
                            message = "Extraction node stopped",
                            detail = "android-node: stopped",
                            recordFailedCount = false,
                        )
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
                reportFailureBestEffort(
                    settings = settings,
                    taskId = task.id,
                    code = "PROVIDER_UNAVAILABLE",
                    message = "Extraction node stopped",
                    detail = "android-node: stopped",
                    recordFailedCount = false,
                )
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
            reportFailureBestEffort(
                settings = settings,
                taskId = task.id,
                code = "PROVIDER_UNAVAILABLE",
                message = error.message ?: "Task failed",
                detail = error.javaClass.simpleName,
                recordFailedCount = true,
            )
        } finally {
            progressDispatcher.stop()
            withContext(NonCancellable + Dispatchers.IO) {
                runCatchingCancellable { workRoot.deleteRecursively() }
            }
            tracker.removeTask(task.id)
            if (selfJob != null) {
                activeTasks.remove(task.id, selfJob)
            } else {
                activeTasks.remove(task.id)
            }
            activeTaskKinds.remove(task.id)
            ToolSwapDrainGate.shared.onTaskFinished(task.id)
            val shouldSendDeferredDisconnect = disconnectController.onTaskFinished(task.id)
            if (shouldSendDeferredDisconnect) {
                withContext(NonCancellable) {
                    sendServerDisconnect(latestSettingsRef.get())
                }
            }
            syncPowerLocks()
            refreshNotification(true)
            signalLoopWake()
        }
    }

    private suspend fun pushProgressNow(
        settings: NodeSettings,
        taskId: String,
        update: TaskProgress,
    ): Boolean {
        val response = try {
            val res = apiClient.reportProgress(
                baseUrl = settings.apiBaseUrl,
                token = settings.nodeToken,
                taskId = taskId,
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
            logStore.warn("NODE", "Server cancelled task ${taskId.take(8)}")
            return false
        }
        return true
    }

    private suspend fun uploadAndCompleteJob(
        task: RemoteTask,
        settings: NodeSettings,
        nodeId: String,
        outcome: TaskExecutionOutcome.JobFiles,
        taskStartedAtMs: Long,
        originSuffix: String,
        progressDispatcher: TaskProgressDispatcher,
        onProgress: suspend (TaskProgress) -> Boolean,
    ) {
        val requester = task.requester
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
                                    refreshNotification(false)
                                }
                            }
                        }
                    }
                }.awaitAll()
            }

            if (progressDispatcher.isCancelledByServer()) throw TaskCancelledException()
            progressDispatcher.stop()
            retryTransientFinalize("completeTask", task.id) {
                apiClient.completeTask(settings.apiBaseUrl, settings.nodeToken, task.id)
            }
            preferences.recordTaskCompleted()
            tracker.update { it.copy(completedTasksSession = it.completedTasksSession + 1L) }
            activityStore.recordLocalFinished(
                task = task,
                nodeId = nodeId,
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

    private suspend fun reportFailureBestEffort(
        settings: NodeSettings,
        taskId: String,
        code: String,
        message: String?,
        detail: String?,
        recordFailedCount: Boolean,
    ) {
        withContext(NonCancellable) {
            withTimeoutOrNull(3_000L) {
                runCatchingCancellable {
                    apiClient.failTask(
                        baseUrl = settings.apiBaseUrl,
                        token = settings.nodeToken,
                        taskId = taskId,
                        failure = FailedRequest(
                            code = code,
                            message = message?.take(500),
                            detail = detail?.take(2_000),
                        ),
                    )
                }
            }
            if (recordFailedCount) {
                withTimeoutOrNull(3_000L) {
                    runCatchingCancellable { preferences.recordTaskFailed() }
                }
            }
        }
    }

    private suspend fun uploadFileWithRetry(
        settings: NodeSettings,
        taskId: String,
        produced: ProducedFile,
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

    private suspend fun <T> retryTransientFinalize(
        operationName: String,
        taskId: String,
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

    private companion object {
        private const val UPLOAD_UI_THROTTLE_MS = 300L
    }
}
