package dev.sera.toolkit.worker

import android.content.Context
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.os.Build
import androidx.work.CoroutineWorker
import androidx.work.ForegroundInfo
import androidx.work.WorkerParameters
import dev.sera.toolkit.SeraApplication
import dev.sera.toolkit.data.DeviceDownloadManager
import dev.sera.toolkit.data.DownloadTaskRecord
import dev.sera.toolkit.data.DownloadTaskStatus
import dev.sera.toolkit.domain.DeviceFileSaver
import dev.sera.toolkit.domain.DownloadPipeline
import dev.sera.toolkit.domain.Formatters
import dev.sera.toolkit.domain.HistoryEntry
import dev.sera.toolkit.domain.PipelineProgress
import dev.sera.toolkit.domain.PipelineResult
import dev.sera.toolkit.domain.SavedMediaFile
import dev.sera.toolkit.domain.runCatchingCancellable
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import java.time.Instant
import java.util.concurrent.atomic.AtomicBoolean

class DownloadWorker(
    appContext: Context,
    params: WorkerParameters,
) : CoroutineWorker(appContext, params) {

    override suspend fun getForegroundInfo(): ForegroundInfo {
        val app = applicationContext as SeraApplication
        return buildForegroundInfo(
            downloadManager = app.downloadManager,
            taskId = "",
            title = "SERA downloads",
            statusText = "Starting…",
            percent = 0,
            indeterminate = true,
        )
    }

    override suspend fun doWork(): Result {
        val app = applicationContext as SeraApplication
        val preferences = app.preferences
        val apiClient = app.apiClient
        val downloadManager = app.downloadManager
        val coordinator = app.downloadCoordinator

        val pipeline = DownloadPipeline(
            apiClient = apiClient,
            fileSaver = DeviceFileSaver { baseUrl, downloadPath, filename, mimeType, expectedSizeBytes, onProgress ->
                val saved = downloadManager.downloadAndSave(
                    baseUrl = baseUrl,
                    downloadPath = downloadPath,
                    filename = filename,
                    mimeType = mimeType,
                    expectedSizeBytes = expectedSizeBytes,
                    onProgress = onProgress,
                )
                SavedMediaFile(
                    uriString = saved.uri.toString(),
                    filename = saved.filename,
                    mimeType = saved.mimeType,
                    sizeBytes = saved.sizeBytes,
                )
            },
        )

        val connectivityManager = applicationContext.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
        val constrainedUnmetered = inputData.getBoolean(DownloadCoordinator.EXTRA_CONSTRAINED_UNMETERED, false)
        return runDownloadQueue(
            taskStore = PreferencesDownloadTaskStore(preferences),
            coordinator = coordinator,
            pipeline = pipeline,
            isNetworkMetered = { connectivityManager?.isActiveNetworkMetered == true },
            constrainedUnmetered = constrainedUnmetered,
            onCleanupOrphanedPending = {
                if (orphanCleanupStarted.compareAndSet(false, true)) {
                    downloadManager.cleanupOrphanedPendingMediaStoreDownloads {
                        !coordinator.hasActiveTasks()
                    }
                }
            },
            onSetForeground = { taskId, title, statusText, percent, indeterminate ->
                setForeground(
                    buildForegroundInfo(
                        downloadManager = downloadManager,
                        taskId = taskId,
                        title = title,
                        statusText = statusText,
                        percent = percent,
                        indeterminate = indeterminate,
                    ),
                )
            },
            onUpdateProgressNotification = { taskId, title, statusText, percent, indeterminate ->
                downloadManager.postProgressNotification(
                    taskId = taskId,
                    title = title,
                    statusText = statusText,
                    percent = percent,
                    indeterminate = indeterminate,
                )
            },
            onPostCompletion = { taskId, title, fileCount, uriString, mimeType ->
                downloadManager.postCompletionNotification(
                    taskId = taskId,
                    title = title,
                    fileCount = fileCount,
                    uri = android.net.Uri.parse(uriString),
                    mimeType = mimeType,
                )
            },
            onPostFailure = { taskId, title, message, hint ->
                downloadManager.postFailureNotification(
                    taskId = taskId,
                    title = title,
                    message = message,
                    hint = hint,
                )
            },
        )
    }

    private fun buildForegroundInfo(
        downloadManager: DeviceDownloadManager,
        taskId: String,
        title: String,
        statusText: String,
        percent: Int,
        indeterminate: Boolean,
    ): ForegroundInfo {
        val notification = downloadManager.buildProgressNotification(
            taskId = taskId,
            title = title,
            statusText = statusText,
            percent = percent,
            indeterminate = indeterminate,
        )
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ForegroundInfo(
                DeviceDownloadManager.PROGRESS_NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC,
            )
        } else {
            ForegroundInfo(
                DeviceDownloadManager.PROGRESS_NOTIFICATION_ID,
                notification,
            )
        }
    }

    companion object {
        internal const val PROGRESS_NOTIFICATION_THROTTLE_MS = 600L
        internal const val DEFAULT_MAX_CONCURRENT_TASKS = 3
        private val orphanCleanupStarted = AtomicBoolean(false)

        private data class TaskMetadataPatch(
            val remoteJobId: String?,
            val title: String,
            val providerLabel: String,
        )

        private data class ProgressNotificationUpdate(
            val taskId: String,
            val title: String,
            val statusText: String,
            val percent: Int,
            val indeterminate: Boolean,
        )

        private data class ClaimOutcome(
            val task: DownloadTaskRecord?,
            val hasMoreQueued: Boolean,
            val retryRequested: Boolean = false,
            val stopQueue: Boolean = false,
        )

        internal suspend fun runDownloadQueue(
            taskStore: DownloadTaskStore,
            coordinator: DownloadCoordinator,
            pipeline: DownloadPipeline,
            isNetworkMetered: () -> Boolean = { false },
            constrainedUnmetered: Boolean = false,
            onCleanupOrphanedPending: suspend () -> Unit = {},
            onSetForeground: suspend (
                taskId: String,
                title: String,
                statusText: String,
                percent: Int,
                indeterminate: Boolean,
            ) -> Unit,
            onUpdateProgressNotification: (
                taskId: String,
                title: String,
                statusText: String,
                percent: Int,
                indeterminate: Boolean,
            ) -> Unit = { _, _, _, _, _ -> },
            onPostCompletion: (
                taskId: String,
                title: String,
                fileCount: Int,
                uriString: String,
                mimeType: String,
            ) -> Unit,
            onPostFailure: (
                taskId: String,
                title: String,
                message: String,
                hint: String?,
            ) -> Unit,
            nowMillis: () -> Long = { System.nanoTime() / 1_000_000L },
            maxConcurrency: Int = DEFAULT_MAX_CONCURRENT_TASKS,
        ): Result {
            val concurrency = maxConcurrency.coerceAtLeast(1)

            taskStore.updateDownloadTasks { tasks ->
                tasks.map { task ->
                    if (task.status == DownloadTaskStatus.RUNNING && !coordinator.isTaskActive(task.id)) {
                        task.copy(status = DownloadTaskStatus.QUEUED, step = "Queued")
                    } else {
                        task
                    }
                }
            }

            val foregroundMutex = Mutex()
            var enteredForeground = false
            val shouldRetry = AtomicBoolean(false)
            val stopClaiming = AtomicBoolean(false)

            suspend fun claimNextTask(): ClaimOutcome {
                val currentSettings = taskStore.currentSettings()
                if (currentSettings.wifiOnly && isNetworkMetered()) {
                    val hasQueued = taskStore.currentDownloadTasks().any {
                        it.status == DownloadTaskStatus.QUEUED && !coordinator.isTaskCancelledByUser(it.id)
                    }
                    if (hasQueued) {
                        if (constrainedUnmetered) {
                            return ClaimOutcome(null, hasMoreQueued = false, retryRequested = true, stopQueue = true)
                        }
                        coordinator.scheduleWorker(wifiOnly = true, replaceIfIdle = true)
                    }
                    return ClaimOutcome(null, hasMoreQueued = false, stopQueue = true)
                }

                var claimedTask: DownloadTaskRecord? = null
                var hasMoreQueued = false
                try {
                    taskStore.updateDownloadTasks { tasks ->
                        claimedTask?.let { coordinator.finishTask(it.id) }
                        claimedTask = null
                        hasMoreQueued = false
                        val queued = tasks.filter {
                            it.status == DownloadTaskStatus.QUEUED &&
                                !coordinator.isTaskCancelledByUser(it.id)
                        }
                        val candidate = queued.minByOrNull { it.createdAtEpochMs }
                        if (candidate == null) {
                            tasks
                        } else {
                            hasMoreQueued = queued.size > 1
                            val running = candidate.copy(
                                status = DownloadTaskStatus.RUNNING,
                                step = "Starting…",
                                percent = 0,
                                indeterminate = true,
                                updatedAtEpochMs = System.currentTimeMillis(),
                            )
                            claimedTask = running
                            coordinator.markTaskActive(candidate.id)
                            tasks.map { task -> if (task.id == candidate.id) running else task }
                        }
                    }
                } catch (e: CancellationException) {
                    val orphaned = claimedTask
                    if (orphaned != null) {
                        val userCancelled = coordinator.isTaskCancelledByUser(orphaned.id)
                        if (!userCancelled) {
                            withContext(NonCancellable) {
                                requeueIfStillRunning(taskStore, orphaned.id)
                            }
                        }
                        coordinator.finishTask(orphaned.id)
                        return ClaimOutcome(
                            task = null,
                            hasMoreQueued = false,
                            retryRequested = !userCancelled,
                            stopQueue = true,
                        )
                    }
                    throw e
                } catch (t: Throwable) {
                    claimedTask?.let { coordinator.finishTask(it.id) }
                    throw t
                }
                return ClaimOutcome(task = claimedTask, hasMoreQueued = hasMoreQueued)
            }

            try {
                coroutineScope {
                    val cleanupJob = if (!coordinator.hasActiveTasks()) {
                        launch(Dispatchers.IO) {
                            runCatchingCancellable { onCleanupOrphanedPending() }
                        }
                    } else {
                        null
                    }
                    val slotEvents = Channel<Unit>(Channel.CONFLATED)
                    val queueWatcherJob = launch {
                        taskStore.tasks.collect { tasks ->
                            if (
                                !stopClaiming.get() &&
                                tasks.any {
                                    it.status == DownloadTaskStatus.QUEUED &&
                                        !coordinator.isTaskCancelledByUser(it.id)
                                }
                            ) {
                                slotEvents.trySend(Unit)
                            }
                        }
                    }
                    val activeJobs = mutableSetOf<Job>()
                    try {
                        while (true) {
                            activeJobs.removeAll { it.isCompleted }

                            while (!stopClaiming.get() && activeJobs.size < concurrency) {
                                val claim = claimNextTask()
                                if (claim.retryRequested) {
                                    shouldRetry.set(true)
                                }
                                if (claim.stopQueue) {
                                    stopClaiming.set(true)
                                    break
                                }
                                val nextTask = claim.task ?: break
                                if (coordinator.isTaskCancelledByUser(nextTask.id)) {
                                    coordinator.finishTask(nextTask.id)
                                    if (!claim.hasMoreQueued) break
                                    continue
                                }

                                val initialNotifyAtMonoMs = nowMillis()
                                val promotedOk = try {
                                    foregroundMutex.withLock {
                                        if (!enteredForeground) {
                                            val fgResult = runCatchingCancellable {
                                                onSetForeground(
                                                    nextTask.id,
                                                    nextTask.title,
                                                    nextTask.step,
                                                    0,
                                                    true,
                                                )
                                            }
                                            if (fgResult.isSuccess) {
                                                enteredForeground = true
                                            }
                                        } else {
                                            runCatchingCancellable {
                                                onUpdateProgressNotification(
                                                    nextTask.id,
                                                    nextTask.title,
                                                    nextTask.step,
                                                    0,
                                                    true,
                                                )
                                            }
                                        }
                                    }
                                    true
                                } catch (e: CancellationException) {
                                    val userCancelled = coordinator.isTaskCancelledByUser(nextTask.id)
                                    if (!userCancelled) {
                                        withContext(NonCancellable) {
                                            requeueIfStillRunning(taskStore, nextTask.id)
                                        }
                                        shouldRetry.set(true)
                                        stopClaiming.set(true)
                                    }
                                    coordinator.finishTask(nextTask.id)
                                    if (!currentCoroutineContext().isActive) {
                                        throw e
                                    }
                                    false
                                }
                                if (!promotedOk) break

                                if (coordinator.isTaskCancelledByUser(nextTask.id)) {
                                    coordinator.finishTask(nextTask.id)
                                    if (!claim.hasMoreQueued) break
                                    continue
                                }

                                val runnerJob = launch {
                                    try {
                                        executeSingleTask(
                                            task = nextTask,
                                            pipeline = pipeline,
                                            taskStore = taskStore,
                                            coordinator = coordinator,
                                            initialNotificationAtMonoMs = initialNotifyAtMonoMs,
                                            onUpdateProgressNotification = onUpdateProgressNotification,
                                            onPostCompletion = onPostCompletion,
                                            onPostFailure = onPostFailure,
                                            nowMillis = nowMillis,
                                        )
                                    } catch (e: CancellationException) {
                                        val userCancelled = coordinator.isTaskCancelledByUser(nextTask.id)
                                        if (!userCancelled) {
                                            withContext(NonCancellable) {
                                                requeueIfStillRunning(taskStore, nextTask.id)
                                            }
                                            shouldRetry.set(true)
                                            stopClaiming.set(true)
                                        }
                                        if (!currentCoroutineContext().isActive) {
                                            throw e
                                        }
                                    } finally {
                                        coordinator.finishTask(nextTask.id)
                                        slotEvents.trySend(Unit)
                                    }
                                }
                                activeJobs.add(runnerJob)
                                if (!claim.hasMoreQueued) break
                            }

                            activeJobs.removeAll { it.isCompleted }
                            if (activeJobs.isEmpty()) {
                                if (stopClaiming.get()) break
                                val anyRemaining = taskStore.currentDownloadTasks().any {
                                    it.status == DownloadTaskStatus.QUEUED &&
                                        !coordinator.isTaskCancelledByUser(it.id)
                                }
                                if (!anyRemaining) break
                            } else if (stopClaiming.get()) {
                                activeJobs.toList().forEach { it.join() }
                                break
                            } else {
                                slotEvents.receive()
                            }
                        }
                    } finally {
                        queueWatcherJob.cancel()
                        cleanupJob?.cancel()
                        slotEvents.close()
                    }
                }
            } catch (e: CancellationException) {
                if (shouldRetry.get()) {
                    return Result.retry()
                }
                if (!currentCoroutineContext().isActive) {
                    return Result.success()
                }
                throw e
            }

            return if (shouldRetry.get()) Result.retry() else Result.success()
        }

        private suspend fun requeueIfStillRunning(
            taskStore: DownloadTaskStore,
            taskId: String,
        ) {
            taskStore.updateDownloadTasks { tasks ->
                tasks.map { task ->
                    if (task.id == taskId && task.status == DownloadTaskStatus.RUNNING) {
                        task.copy(
                            status = DownloadTaskStatus.QUEUED,
                            step = "Waiting for connection…",
                            updatedAtEpochMs = System.currentTimeMillis(),
                        )
                    } else {
                        task
                    }
                }
            }
        }

        private suspend fun executeSingleTask(
            task: DownloadTaskRecord,
            pipeline: DownloadPipeline,
            taskStore: DownloadTaskStore,
            coordinator: DownloadCoordinator,
            initialNotificationAtMonoMs: Long,
            onUpdateProgressNotification: (
                taskId: String,
                title: String,
                statusText: String,
                percent: Int,
                indeterminate: Boolean,
            ) -> Unit,
            onPostCompletion: (
                taskId: String,
                title: String,
                fileCount: Int,
                uriString: String,
                mimeType: String,
            ) -> Unit,
            onPostFailure: (
                taskId: String,
                title: String,
                message: String,
                hint: String?,
            ) -> Unit,
            nowMillis: () -> Long,
        ) {
            var lastNotificationAtMonoMs = initialNotificationAtMonoMs
            var persistedRemoteJobId = task.remoteJobId
            var persistedTitle = task.title
            var persistedProvider = task.providerLabel

            var outcome: PipelineResult? = null
            coroutineScope {
                val notificationChannel = Channel<ProgressNotificationUpdate>(Channel.CONFLATED)
                val metadataChannel = Channel<TaskMetadataPatch>(Channel.CONFLATED)
                val notifierJob = launch(Dispatchers.Default) {
                    for (update in notificationChannel) {
                        runCatchingCancellable {
                            onUpdateProgressNotification(
                                update.taskId,
                                update.title,
                                update.statusText,
                                update.percent,
                                update.indeterminate,
                            )
                        }
                    }
                }
                val metadataJob = launch(Dispatchers.IO) {
                    for (patch in metadataChannel) {
                        val nowEpochMs = System.currentTimeMillis()
                        runCatchingCancellable {
                            taskStore.updateDownloadTasks { tasks ->
                                tasks.map { existing ->
                                    if (existing.id == task.id) {
                                        existing.copy(
                                            remoteJobId = patch.remoteJobId,
                                            title = patch.title,
                                            providerLabel = patch.providerLabel,
                                            updatedAtEpochMs = nowEpochMs,
                                        )
                                    } else {
                                        existing
                                    }
                                }
                            }
                        }
                    }
                }

                val childJob = launch(start = CoroutineStart.LAZY) {
                    outcome = pipeline.execute(task) { progress ->
                        coordinator.updateLiveProgress(
                            task.id,
                            LiveTaskProgress(
                                step = progress.step,
                                percent = progress.percent,
                                indeterminate = progress.indeterminate,
                                speedBytesPerSecond = progress.speedBytesPerSecond,
                                etaSeconds = progress.etaSeconds,
                                currentFile = progress.currentFile,
                                totalFiles = progress.totalFiles,
                            ),
                        )

                        val nextRemoteJobId = progress.remoteJobId?.takeIf { it.isNotBlank() } ?: persistedRemoteJobId
                        val nextTitle = progress.title?.takeIf { it.isNotBlank() } ?: persistedTitle
                        val nextProvider = progress.providerLabel?.takeIf { it.isNotBlank() } ?: persistedProvider
                        if (
                            nextRemoteJobId != persistedRemoteJobId ||
                            nextTitle != persistedTitle ||
                            nextProvider != persistedProvider
                        ) {
                            persistedRemoteJobId = nextRemoteJobId
                            persistedTitle = nextTitle
                            persistedProvider = nextProvider
                            metadataChannel.trySend(
                                TaskMetadataPatch(
                                    remoteJobId = nextRemoteJobId,
                                    title = nextTitle,
                                    providerLabel = nextProvider,
                                ),
                            )
                        }

                        val nowMonoMs = nowMillis()
                        if (nowMonoMs - lastNotificationAtMonoMs >= PROGRESS_NOTIFICATION_THROTTLE_MS) {
                            lastNotificationAtMonoMs = nowMonoMs
                            notificationChannel.trySend(
                                ProgressNotificationUpdate(
                                    taskId = task.id,
                                    title = persistedTitle,
                                    statusText = formatNotificationStatus(progress),
                                    percent = progress.percent,
                                    indeterminate = progress.indeterminate,
                                ),
                            )
                        }
                    }
                }
                val shouldStart = coordinator.registerRunningTask(task.id, childJob)
                try {
                    if (shouldStart) {
                        childJob.start()
                    }
                    childJob.join()
                    notificationChannel.close()
                    metadataChannel.close()
                    notifierJob.join()
                    metadataJob.join()
                } finally {
                    coordinator.unregisterRunningTask(task.id, childJob)
                    notificationChannel.close()
                    metadataChannel.close()
                    if (notifierJob.isActive) {
                        notifierJob.cancel()
                    }
                    if (metadataJob.isActive) {
                        metadataJob.cancel()
                    }
                }
            }

            when (val result = outcome) {
                is PipelineResult.Completed -> {
                    val totalBytes = result.files.sumOf { it.sizeBytes }
                    val entry = HistoryEntry(
                        jobId = result.jobId,
                        title = result.title,
                        source = result.providerLabel,
                        url = task.sourceUrl,
                        filename = result.primaryFile.filename,
                        downloadPath = result.downloadPath,
                        savedAt = Instant.now().toString(),
                        expiresAt = result.expiresAt,
                        localUri = result.primaryFile.uriString,
                        mimeType = result.primaryFile.mimeType,
                        sizeBytes = totalBytes,
                        fileCount = result.files.size,
                    )
                    coordinator.clearLiveProgress(task.id)
                    taskStore.completeTaskWithHistory(task.id, entry)
                    onPostCompletion(
                        task.id,
                        result.title,
                        result.files.size,
                        result.primaryFile.uriString,
                        result.primaryFile.mimeType,
                    )
                }
                is PipelineResult.Failed -> {
                    if (!coordinator.isTaskCancelledByUser(task.id)) {
                        coordinator.clearLiveProgress(task.id)
                        taskStore.updateDownloadTasks { tasks ->
                            tasks.map { existing ->
                                if (existing.id == task.id) {
                                    existing.copy(
                                        remoteJobId = result.remoteJobId ?: existing.remoteJobId,
                                        status = DownloadTaskStatus.FAILED,
                                        step = "Failed",
                                        speedBytesPerSecond = null,
                                        etaSeconds = null,
                                        error = result.error,
                                        updatedAtEpochMs = System.currentTimeMillis(),
                                    )
                                } else {
                                    existing
                                }
                            }
                        }
                        onPostFailure(
                            task.id,
                            persistedTitle,
                            result.error.message,
                            result.error.hint,
                        )
                    }
                }
                null -> Unit
            }
        }

        private fun formatNotificationStatus(progress: PipelineProgress): String {
            val parts = mutableListOf(progress.step)
            if (!progress.indeterminate && progress.percent in 1..100) {
                parts.add("${progress.percent}%")
            }
            val speed = Formatters.formatSpeed(progress.speedBytesPerSecond)
            if (speed.isNotEmpty()) {
                parts.add(speed)
            }
            val eta = Formatters.formatEta(progress.etaSeconds)
            if (eta.isNotEmpty()) {
                parts.add(eta)
            }
            return parts.joinToString(" · ")
        }
    }
}
