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
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.time.Instant

class DownloadWorker(
    appContext: Context,
    params: WorkerParameters,
) : CoroutineWorker(appContext, params) {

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
            onCleanupOrphanedPending = { downloadManager.cleanupOrphanedPendingMediaStoreDownloads() },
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
        ): Result {
            if (!coordinator.hasActiveTasks()) {
                onCleanupOrphanedPending()
            }

            taskStore.updateDownloadTasks { tasks ->
                tasks.map { task ->
                    if (task.status == DownloadTaskStatus.RUNNING && !coordinator.isTaskActive(task.id)) {
                        task.copy(status = DownloadTaskStatus.QUEUED, step = "Queued")
                    } else {
                        task
                    }
                }
            }

            while (true) {
                val currentSettings = taskStore.currentSettings()
                if (currentSettings.wifiOnly && isNetworkMetered()) {
                    val hasQueued = taskStore.currentDownloadTasks().any {
                        it.status == DownloadTaskStatus.QUEUED && !coordinator.isTaskCancelledByUser(it.id)
                    }
                    if (hasQueued) {
                        if (constrainedUnmetered) {
                            return Result.retry()
                        }
                        coordinator.scheduleWorker(wifiOnly = true, replaceIfIdle = true)
                    }
                    return Result.success()
                }
                var claimedTask: DownloadTaskRecord? = null
                try {
                    taskStore.updateDownloadTasks { tasks ->
                        claimedTask?.let { coordinator.finishTask(it.id) }
                        claimedTask = null
                        val candidate = tasks
                            .filter {
                                it.status == DownloadTaskStatus.QUEUED &&
                                    !coordinator.isTaskCancelledByUser(it.id)
                            }
                            .minByOrNull { it.createdAtEpochMs }
                        if (candidate == null) {
                            tasks
                        } else {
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
                        if (!userCancelled) {
                            return Result.retry()
                        }
                        return Result.success()
                    }
                    throw e
                } catch (t: Throwable) {
                    claimedTask?.let { coordinator.finishTask(it.id) }
                    throw t
                }

                val nextTask = claimedTask ?: break

                try {
                    if (coordinator.isTaskCancelledByUser(nextTask.id)) {
                        continue
                    }

                    runCatchingCancellable {
                        onSetForeground(
                            nextTask.id,
                            nextTask.title,
                            nextTask.step,
                            0,
                            true,
                        )
                    }

                    if (coordinator.isTaskCancelledByUser(nextTask.id)) {
                        continue
                    }

                    executeSingleTask(
                        task = nextTask,
                        pipeline = pipeline,
                        taskStore = taskStore,
                        coordinator = coordinator,
                        onSetForeground = onSetForeground,
                        onPostCompletion = onPostCompletion,
                        onPostFailure = onPostFailure,
                    )
                } catch (e: CancellationException) {
                    val userCancelled = coordinator.isTaskCancelledByUser(nextTask.id)
                    if (!userCancelled) {
                        withContext(NonCancellable) {
                            requeueIfStillRunning(taskStore, nextTask.id)
                        }
                        return Result.retry()
                    }
                    if (!currentCoroutineContext().isActive) {
                        return Result.success()
                    }
                } finally {
                    coordinator.finishTask(nextTask.id)
                }
            }

            return Result.success()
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
            onSetForeground: suspend (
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
        ) {
            var lastUpdateAtMonoMs = 0L
            var hasUpdated = false
            var lastPercent = -1
            var lastStep = ""

            var outcome: PipelineResult? = null
            coroutineScope {
                val childJob = launch(start = CoroutineStart.LAZY) {
                    outcome = pipeline.execute(task) { progress ->
                        val nowMonoMs = System.nanoTime() / 1_000_000L
                        val stepChanged = progress.step != lastStep
                        val pctChanged = progress.percent != lastPercent
                        if (hasUpdated && !stepChanged && !pctChanged && nowMonoMs - lastUpdateAtMonoMs < 300L) {
                            return@execute
                        }
                        hasUpdated = true
                        lastUpdateAtMonoMs = nowMonoMs
                        lastPercent = progress.percent
                        lastStep = progress.step
                        val nowEpochMs = System.currentTimeMillis()

                        taskStore.updateDownloadTasks { tasks ->
                            tasks.map { existing ->
                                if (existing.id == task.id) {
                                    existing.copy(
                                        remoteJobId = progress.remoteJobId ?: existing.remoteJobId,
                                        title = progress.title?.ifBlank { existing.title } ?: existing.title,
                                        providerLabel = progress.providerLabel?.ifBlank { existing.providerLabel }
                                            ?: existing.providerLabel,
                                        step = progress.step,
                                        percent = progress.percent,
                                        indeterminate = progress.indeterminate,
                                        speedBytesPerSecond = progress.speedBytesPerSecond,
                                        etaSeconds = progress.etaSeconds,
                                        currentFile = progress.currentFile,
                                        totalFiles = progress.totalFiles,
                                        updatedAtEpochMs = nowEpochMs,
                                    )
                                } else {
                                    existing
                                }
                            }
                        }

                        val statusLine = formatNotificationStatus(progress)
                        runCatchingCancellable {
                            onSetForeground(
                                task.id,
                                progress.title ?: task.title,
                                statusLine,
                                progress.percent,
                                progress.indeterminate,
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
                } finally {
                    coordinator.unregisterRunningTask(task.id, childJob)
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
                            task.title,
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
