package dev.sera.toolkit.worker

import android.content.Context
import androidx.work.Constraints
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.OutOfQuotaPolicy
import androidx.work.WorkManager
import androidx.work.workDataOf
import dev.sera.toolkit.data.DownloadTaskRecord
import dev.sera.toolkit.data.DownloadTaskStatus
import dev.sera.toolkit.data.SeraApiClient
import dev.sera.toolkit.data.SeraPreferences
import dev.sera.toolkit.data.UserSettings
import dev.sera.toolkit.domain.Formatters
import dev.sera.toolkit.domain.HistoryEntry
import dev.sera.toolkit.model.MediaInfo
import dev.sera.toolkit.model.MediaKind
import dev.sera.toolkit.model.PackagingMode
import dev.sera.toolkit.model.SubtitleRequest
import dev.sera.toolkit.model.TrimRequest
import java.net.URLEncoder
import java.time.Instant
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.withTimeoutOrNull
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

data class LiveTaskProgress(
    val step: String,
    val percent: Int = 0,
    val indeterminate: Boolean = true,
    val speedBytesPerSecond: Double? = null,
    val etaSeconds: Double? = null,
    val currentFile: Int? = null,
    val totalFiles: Int? = null,
)

internal interface DownloadTaskStore {
    val tasks: Flow<List<DownloadTaskRecord>>
    suspend fun currentSettings(): UserSettings
    suspend fun currentDownloadTasks(): List<DownloadTaskRecord>
    suspend fun updateDownloadTasks(transform: (List<DownloadTaskRecord>) -> List<DownloadTaskRecord>)
    suspend fun addHistoryEntry(entry: HistoryEntry)
    suspend fun completeTaskWithHistory(taskId: String, entry: HistoryEntry)
}

internal class PreferencesDownloadTaskStore(
    private val preferences: SeraPreferences,
) : DownloadTaskStore {
    override val tasks: Flow<List<DownloadTaskRecord>> = preferences.downloadTasks

    override suspend fun currentSettings(): UserSettings = preferences.currentSettings()

    override suspend fun currentDownloadTasks(): List<DownloadTaskRecord> = preferences.currentDownloadTasks()

    override suspend fun updateDownloadTasks(
        transform: (List<DownloadTaskRecord>) -> List<DownloadTaskRecord>,
    ) = preferences.updateDownloadTasks(transform)

    override suspend fun addHistoryEntry(entry: HistoryEntry) = preferences.addHistoryEntry(entry)

    override suspend fun completeTaskWithHistory(taskId: String, entry: HistoryEntry) =
        preferences.completeTaskWithHistory(taskId, entry)
}

class DownloadCoordinator internal constructor(
    private val taskStore: DownloadTaskStore,
    private val apiClient: SeraApiClient,
    private val scheduleWorkerAction: (wifiOnly: Boolean, replaceIfIdle: Boolean) -> Unit,
    private val cancelWorkAction: () -> Unit,
) {
    constructor(
        context: Context,
        preferences: SeraPreferences,
        apiClient: SeraApiClient,
    ) : this(
        taskStore = PreferencesDownloadTaskStore(preferences),
        apiClient = apiClient,
        scheduleWorkerAction = { wifiOnly, replaceIfIdle ->
            enqueueWorkManager(context, wifiOnly, replaceIfIdle)
        },
        cancelWorkAction = {
            WorkManager.getInstance(context).cancelUniqueWork(UNIQUE_WORK_NAME)
        },
    )

    private val runningJobs = ConcurrentHashMap<String, Job>()
    private val activeTaskIds = ConcurrentHashMap.newKeySet<String>()
    private val cancelledTaskIds = ConcurrentHashMap.newKeySet<String>()
    private val liveProgress = MutableStateFlow<Map<String, LiveTaskProgress>>(emptyMap())

    val tasks: Flow<List<DownloadTaskRecord>> = combine(taskStore.tasks, liveProgress) { persisted, live ->
        if (live.isEmpty()) {
            persisted
        } else {
            persisted.map { task ->
                val progress = live[task.id]
                if (progress != null && task.status == DownloadTaskStatus.RUNNING) {
                    task.copy(
                        step = progress.step,
                        percent = progress.percent,
                        indeterminate = progress.indeterminate,
                        speedBytesPerSecond = progress.speedBytesPerSecond,
                        etaSeconds = progress.etaSeconds,
                        currentFile = progress.currentFile,
                        totalFiles = progress.totalFiles,
                    )
                } else {
                    task
                }
            }
        }
    }

    internal fun updateLiveProgress(taskId: String, progress: LiveTaskProgress) {
        liveProgress.update { current ->
            if (current[taskId] == progress) current else current + (taskId to progress)
        }
    }

    internal fun clearLiveProgress(taskId: String) {
        liveProgress.update { current ->
            if (taskId in current) current - taskId else current
        }
    }

    internal fun markTaskActive(taskId: String) {
        activeTaskIds.add(taskId)
    }

    internal fun isTaskActive(taskId: String): Boolean {
        return taskId in activeTaskIds
    }

    internal fun hasActiveTasks(): Boolean {
        return activeTaskIds.isNotEmpty() || runningJobs.isNotEmpty()
    }

    internal fun registerRunningTask(taskId: String, job: Job): Boolean {
        runningJobs[taskId] = job
        if (taskId in cancelledTaskIds) {
            job.cancel()
            return false
        }
        return true
    }

    internal fun unregisterRunningTask(taskId: String, job: Job) {
        runningJobs.remove(taskId, job)
    }

    internal fun finishTask(taskId: String) {
        runningJobs.remove(taskId)
        activeTaskIds.remove(taskId)
        cancelledTaskIds.remove(taskId)
        clearLiveProgress(taskId)
    }

    internal fun isTaskCancelledByUser(taskId: String): Boolean {
        return taskId in cancelledTaskIds
    }

    suspend fun enqueueResolved(
        sourceUrl: String,
        info: MediaInfo,
        optionIds: List<String>,
        selectedItemIndices: List<Int>,
        selectedKind: MediaKind?,
        selectedQualityLabel: String?,
        packaging: PackagingMode,
        filename: String?,
        trim: TrimRequest?,
        subtitles: SubtitleRequest?,
        maxItemsPerJob: Int?,
    ): String {
        val settings = taskStore.currentSettings()
        val taskId = UUID.randomUUID().toString()
        val now = System.currentTimeMillis()
        val cleanFilename = filename?.trim()?.takeIf { it.isNotEmpty() }
        val directOption = if (
            optionIds.size == 1 &&
            trim == null &&
            subtitles == null &&
            packaging != PackagingMode.ZIP
        ) {
            val targetId = optionIds.first()
            info.items.asSequence()
                .flatMap { it.options.asSequence() }
                .firstOrNull { it.id == targetId && Formatters.isSafeDownloadPath(it.streamUrl) }
        } else {
            null
        }
        val directStreamPath = directOption?.streamUrl?.let { path ->
            if (cleanFilename != null) {
                val sep = if ('?' in path) '&' else '?'
                "$path${sep}filename=${URLEncoder.encode(cleanFilename, "UTF-8")}"
            } else {
                path
            }
        }
        val directStreamFilename = directOption?.let { opt ->
            val rawStem = (cleanFilename ?: info.title.ifBlank { "download" })
                .replace(Regex("[\\\\/:*?\"<>|\\u0000-\\u001f]+"), " ")
                .replace(Regex("\\s+"), " ")
                .trim()
                .take(120)
                .ifEmpty { "download" }
            val ext = opt.container.lowercase().filter { it.isLetterOrDigit() }.ifEmpty { "bin" }
            if (rawStem.lowercase().endsWith(".$ext")) rawStem else "$rawStem.$ext"
        }
        val directStreamMime = directOption?.container?.let(::mimeTypeForContainer)
        val directStreamExpiresAt = directOption?.let {
            Instant.ofEpochMilli(now + info.expiresIn.coerceAtLeast(60L) * 1_000L).toString()
        }
        val record = DownloadTaskRecord(
            id = taskId,
            sourceUrl = sourceUrl,
            serverUrl = settings.serverUrl,
            title = info.title.ifBlank { sourceUrl },
            providerLabel = info.providerLabel,
            infoId = info.id,
            optionIds = optionIds,
            selectedItemIndices = selectedItemIndices,
            selectedKind = selectedKind,
            selectedQualityLabel = selectedQualityLabel,
            packaging = packaging,
            filename = cleanFilename,
            trim = trim,
            subtitles = subtitles,
            maxItemsPerJob = maxItemsPerJob,
            directStreamPath = directStreamPath,
            directStreamFilename = directStreamFilename,
            directStreamMimeType = directStreamMime,
            directStreamSizeBytes = directOption?.filesizeBytes,
            directStreamExpiresAt = directStreamExpiresAt,
            status = DownloadTaskStatus.QUEUED,
            step = "Queued",
            createdAtEpochMs = now,
            updatedAtEpochMs = now,
        )
        taskStore.updateDownloadTasks { current -> listOf(record) + current }
        scheduleWorker(wifiOnly = settings.wifiOnly, replaceIfIdle = false)
        return taskId
    }

    suspend fun enqueueQuickUrls(
        urls: List<String>,
        preferredKind: MediaKind? = null,
        maxItemsPerJob: Int? = null,
    ): List<String> {
        if (urls.isEmpty()) return emptyList()
        val settings = taskStore.currentSettings()
        val effectiveKind = preferredKind ?: settings.preferredKind
        val now = System.currentTimeMillis()
        val records = urls.mapIndexed { idx, url ->
            DownloadTaskRecord(
                id = UUID.randomUUID().toString(),
                sourceUrl = url,
                serverUrl = settings.serverUrl,
                title = url,
                selectedKind = effectiveKind,
                maxItemsPerJob = maxItemsPerJob,
                status = DownloadTaskStatus.QUEUED,
                step = "Queued",
                createdAtEpochMs = now + idx,
                updatedAtEpochMs = now + idx,
            )
        }
        taskStore.updateDownloadTasks { current -> records.reversed() + current }
        scheduleWorker(wifiOnly = settings.wifiOnly, replaceIfIdle = false)
        return records.map { it.id }
    }

    suspend fun cancelTask(taskId: String) {
        cancelledTaskIds.add(taskId)
        clearLiveProgress(taskId)
        var existing: DownloadTaskRecord? = null
        var remainingActive = false
        taskStore.updateDownloadTasks { list ->
            existing = list.firstOrNull { it.id == taskId }
            val filtered = list.filterNot { it.id == taskId }
            remainingActive = filtered.any {
                it.status == DownloadTaskStatus.QUEUED || it.status == DownloadTaskStatus.RUNNING
            }
            filtered
        }

        val activeJob = runningJobs[taskId]
        val remoteJobId = existing?.remoteJobId
        val serverUrl = existing?.serverUrl
        if (activeJob != null) {
            activeJob.cancel()
        } else if (remoteJobId != null && serverUrl != null) {
            withTimeoutOrNull(REMOTE_CANCEL_TIMEOUT_MS) {
                apiClient.cancelJob(serverUrl, remoteJobId)
            }
        }

        if (activeJob == null && taskId !in activeTaskIds) {
            cancelledTaskIds.remove(taskId)
        }

        if (!remainingActive && runningJobs.isEmpty() && activeTaskIds.isEmpty()) {
            cancelWorkAction()
        }
    }

    suspend fun retryTask(taskId: String) {
        if (taskId in activeTaskIds || runningJobs.containsKey(taskId)) return
        cancelledTaskIds.remove(taskId)
        clearLiveProgress(taskId)
        val settings = taskStore.currentSettings()
        val now = System.currentTimeMillis()
        var requeued = false
        taskStore.updateDownloadTasks { list ->
            list.map { task ->
                if (task.id == taskId && task.status == DownloadTaskStatus.FAILED) {
                    requeued = true
                    task.copy(
                        serverUrl = settings.serverUrl,
                        infoId = null,
                        optionIds = emptyList(),
                        directStreamPath = null,
                        directStreamFilename = null,
                        directStreamMimeType = null,
                        directStreamSizeBytes = null,
                        directStreamExpiresAt = null,
                        remoteJobId = null,
                        status = DownloadTaskStatus.QUEUED,
                        step = "Queued",
                        percent = 0,
                        indeterminate = true,
                        speedBytesPerSecond = null,
                        etaSeconds = null,
                        currentFile = null,
                        totalFiles = null,
                        error = null,
                        updatedAtEpochMs = now,
                    )
                } else {
                    task
                }
            }
        }
        if (requeued) {
            scheduleWorker(wifiOnly = settings.wifiOnly, replaceIfIdle = false)
        }
    }

    suspend fun removeTask(taskId: String) {
        clearLiveProgress(taskId)
        taskStore.updateDownloadTasks { list -> list.filterNot { it.id == taskId } }
    }

    suspend fun clearFailedTasks() {
        taskStore.updateDownloadTasks { list ->
            list.filter { it.status == DownloadTaskStatus.QUEUED || it.status == DownloadTaskStatus.RUNNING }
        }
    }

    suspend fun onWifiOnlyChanged(wifiOnly: Boolean) {
        val hasQueued = taskStore.currentDownloadTasks().any { it.status == DownloadTaskStatus.QUEUED }
        if (hasQueued && runningJobs.isEmpty() && activeTaskIds.isEmpty()) {
            scheduleWorker(wifiOnly = wifiOnly, replaceIfIdle = true)
        }
    }

    internal fun scheduleWorker(wifiOnly: Boolean, replaceIfIdle: Boolean) {
        scheduleWorkerAction(wifiOnly, replaceIfIdle)
    }

    companion object {
        const val UNIQUE_WORK_NAME = "sera_download_queue"
        const val EXTRA_CONSTRAINED_UNMETERED = "extra_constrained_unmetered"
        private const val REMOTE_CANCEL_TIMEOUT_MS = 4_000L

        private fun mimeTypeForContainer(container: String): String {
            return when (container.lowercase()) {
                "mp4", "m4v" -> "video/mp4"
                "webm" -> "video/webm"
                "mkv" -> "video/x-matroska"
                "mov" -> "video/quicktime"
                "mp3" -> "audio/mpeg"
                "m4a" -> "audio/mp4"
                "opus", "ogg" -> "audio/ogg"
                "wav" -> "audio/wav"
                "flac" -> "audio/flac"
                "jpg", "jpeg" -> "image/jpeg"
                "png" -> "image/png"
                "webp" -> "image/webp"
                "gif" -> "image/gif"
                "avif" -> "image/avif"
                else -> "application/octet-stream"
            }
        }

        private fun enqueueWorkManager(context: Context, wifiOnly: Boolean, replaceIfIdle: Boolean) {
            val constraints = Constraints.Builder()
                .setRequiredNetworkType(if (wifiOnly) NetworkType.UNMETERED else NetworkType.CONNECTED)
                .build()
            val inputData = workDataOf(EXTRA_CONSTRAINED_UNMETERED to wifiOnly)
            val request = OneTimeWorkRequestBuilder<DownloadWorker>()
                .setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
                .setConstraints(constraints)
                .setInputData(inputData)
                .build()
            val policy = if (replaceIfIdle) ExistingWorkPolicy.REPLACE else ExistingWorkPolicy.APPEND_OR_REPLACE
            WorkManager.getInstance(context).enqueueUniqueWork(UNIQUE_WORK_NAME, policy, request)
        }
    }
}
