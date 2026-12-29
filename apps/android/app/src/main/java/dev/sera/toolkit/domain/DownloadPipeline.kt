package dev.sera.toolkit.domain

import dev.sera.toolkit.data.DiskWriteException
import dev.sera.toolkit.data.DownloadExpiredException
import dev.sera.toolkit.data.DownloadHttpException
import dev.sera.toolkit.data.DownloadTaskRecord
import dev.sera.toolkit.data.SeraApiClient
import dev.sera.toolkit.data.SeraApiException
import dev.sera.toolkit.data.TransferProgress
import dev.sera.toolkit.model.CreateJobRequest
import dev.sera.toolkit.model.ErrorCodes
import dev.sera.toolkit.model.Job
import dev.sera.toolkit.model.JobError
import dev.sera.toolkit.model.JobState
import dev.sera.toolkit.model.MAX_FILENAME_LENGTH
import dev.sera.toolkit.model.MAX_SELECTED_ITEMS
import dev.sera.toolkit.model.MediaInfo
import dev.sera.toolkit.model.PackagingMode
import java.time.Instant
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import java.io.IOException
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger
import kotlin.math.roundToInt

data class SavedMediaFile(
    val uriString: String,
    val filename: String,
    val mimeType: String,
    val sizeBytes: Long,
)

fun interface DeviceFileSaver {
    suspend fun saveFile(
        baseUrl: String,
        downloadPath: String,
        filename: String,
        mimeType: String,
        expectedSizeBytes: Long?,
        onProgress: suspend (TransferProgress) -> Unit,
    ): SavedMediaFile
}

data class PipelineProgress(
    val remoteJobId: String? = null,
    val title: String? = null,
    val providerLabel: String? = null,
    val step: String,
    val percent: Int = 0,
    val indeterminate: Boolean = true,
    val speedBytesPerSecond: Double? = null,
    val etaSeconds: Double? = null,
    val currentFile: Int? = null,
    val totalFiles: Int? = null,
)

sealed interface PipelineResult {
    data class Completed(
        val jobId: String,
        val title: String,
        val providerLabel: String,
        val primaryFile: SavedMediaFile,
        val files: List<SavedMediaFile>,
        val downloadPath: String,
        val expiresAt: String,
    ) : PipelineResult

    data class Failed(
        val error: JobError,
        val remoteJobId: String?,
    ) : PipelineResult
}

class DownloadPipeline(
    private val apiClient: SeraApiClient,
    private val fileSaver: DeviceFileSaver,
    private val maxConcurrentFiles: Int = DEFAULT_MAX_CONCURRENT_FILES,
) {
    suspend fun execute(
        task: DownloadTaskRecord,
        onProgress: suspend (PipelineProgress) -> Unit = {},
    ): PipelineResult {
        val baseUrl = task.serverUrl
        var currentTitle = task.title
        var currentProvider = task.providerLabel
        var activeInfoId = task.infoId
        var activeOptionIds = task.optionIds
        var activeDirectStreamPath = task.directStreamPath
        var activeRemoteJobId: String? = null
        var recoveredOnce = false
        val savedIndividualByIndex = ConcurrentHashMap<Int, SavedMediaFile>()

        try {
            while (true) {
                val directPath = activeDirectStreamPath
                if (
                    !directPath.isNullOrBlank() &&
                    task.trim == null &&
                    task.subtitles == null &&
                    task.packaging != PackagingMode.ZIP
                ) {
                    activeDirectStreamPath = null
                    try {
                        onProgress(
                            PipelineProgress(
                                title = currentTitle,
                                providerLabel = currentProvider,
                                step = "Saving to device…",
                                percent = 0,
                                indeterminate = true,
                            ),
                        )
                        val saved = fileSaver.saveFile(
                            baseUrl = baseUrl,
                            downloadPath = directPath,
                            filename = task.directStreamFilename ?: currentTitle.ifBlank { "download" },
                            mimeType = task.directStreamMimeType ?: "application/octet-stream",
                            expectedSizeBytes = task.directStreamSizeBytes,
                            onProgress = { transfer ->
                                onProgress(
                                    PipelineProgress(
                                        title = currentTitle,
                                        providerLabel = currentProvider,
                                        step = "Saving to device…",
                                        percent = transfer.percent,
                                        indeterminate = transfer.totalBytes <= 0L && transfer.percent <= 0,
                                        speedBytesPerSecond = transfer.speedBytesPerSecond,
                                        etaSeconds = transfer.etaSeconds,
                                    ),
                                )
                            },
                        )
                        return PipelineResult.Completed(
                            jobId = "stream-${task.id}",
                            title = currentTitle.ifBlank { saved.filename },
                            providerLabel = currentProvider.ifBlank { "direct" },
                            primaryFile = saved,
                            files = listOf(saved),
                            downloadPath = directPath,
                            expiresAt = task.directStreamExpiresAt ?: Instant.now().plusSeconds(900L).toString(),
                        )
                    } catch (_: DownloadExpiredException) {
                        if (!recoveredOnce) {
                            recoveredOnce = true
                            activeInfoId = null
                            activeOptionIds = emptyList()
                            continue
                        }
                        throw DownloadExpiredException("Download expired on server.")
                    }
                }

                if (activeInfoId.isNullOrBlank() || activeOptionIds.isEmpty()) {
                    onProgress(
                        PipelineProgress(
                            title = currentTitle,
                            providerLabel = currentProvider,
                            step = if (recoveredOnce) "Refreshing link…" else "Resolving link…",
                            indeterminate = true,
                        ),
                    )
                    val resolved = apiClient.resolveMedia(baseUrl, task.sourceUrl, forceRefresh = recoveredOnce)
                    currentTitle = resolved.title.ifBlank { currentTitle }
                    currentProvider = resolved.providerLabel.ifBlank { currentProvider }
                    val pickedOptions = pickOptionsForTask(resolved, task)
                    if (pickedOptions.isEmpty()) {
                        return PipelineResult.Failed(
                            error = JobError(
                                code = ErrorCodes.MEDIA_UNAVAILABLE,
                                message = "No downloadable format was available for this link.",
                                retryable = false,
                            ),
                            remoteJobId = activeRemoteJobId,
                        )
                    }
                    activeInfoId = resolved.id
                    activeOptionIds = pickedOptions
                }

                onProgress(
                    PipelineProgress(
                        title = currentTitle,
                        providerLabel = currentProvider,
                        step = "Starting download…",
                        indeterminate = true,
                    ),
                )

                val createRequest = CreateJobRequest(
                    infoId = activeInfoId,
                    optionIds = activeOptionIds.distinct(),
                    packaging = task.packaging,
                    filename = task.filename?.trim()?.take(MAX_FILENAME_LENGTH)?.takeIf { it.isNotEmpty() },
                    trim = task.trim,
                    subtitles = task.subtitles,
                )

                val createdJob = try {
                    apiClient.createJob(baseUrl, createRequest)
                } catch (e: SeraApiException) {
                    if (!recoveredOnce && isRecoverableExpiry(e)) {
                        recoveredOnce = true
                        activeInfoId = null
                        activeOptionIds = emptyList()
                        continue
                    }
                    return PipelineResult.Failed(e.apiError, activeRemoteJobId)
                }

                activeRemoteJobId = createdJob.id
                currentCoroutineContext().ensureActive()
                if (currentProvider.isBlank()) {
                    currentProvider = createdJob.provider
                }

                var terminalJob: Job = createdJob
                apiClient.observeJob(baseUrl, createdJob.id, createdJob).collect { job ->
                    terminalJob = job
                    val pct = job.progress.percent.roundToInt().coerceIn(0, 100)
                    onProgress(
                        PipelineProgress(
                            remoteJobId = job.id,
                            title = currentTitle,
                            providerLabel = currentProvider,
                            step = job.step.ifBlank { stepFallback(job.state) },
                            percent = pct,
                            indeterminate = pct <= 0 && !job.state.isTerminal,
                            speedBytesPerSecond = job.progress.speedBytesPerSecond,
                            etaSeconds = job.progress.etaSeconds,
                            currentFile = job.progress.currentFile,
                            totalFiles = job.progress.totalFiles,
                        ),
                    )
                }

                if (shouldRecoverJob(terminalJob) && !recoveredOnce) {
                    recoveredOnce = true
                    activeInfoId = null
                    activeOptionIds = emptyList()
                    activeRemoteJobId = null
                    continue
                }

                if (terminalJob.state != JobState.READY) {
                    val failureError = terminalJob.error ?: when (terminalJob.state) {
                        JobState.EXPIRED -> JobError(
                            code = ErrorCodes.EXPIRED,
                            message = "That download has expired.",
                            retryable = true,
                        )
                        JobState.CANCELLED -> JobError(
                            code = ErrorCodes.CANCELLED,
                            message = "The download was cancelled.",
                            retryable = false,
                        )
                        else -> JobError(
                            code = ErrorCodes.INTERNAL,
                            message = "The download failed.",
                            retryable = true,
                        )
                    }
                    return PipelineResult.Failed(failureError, activeRemoteJobId)
                }

                val result = terminalJob.result ?: return PipelineResult.Failed(
                    error = JobError(
                        code = ErrorCodes.INTERNAL,
                        message = "The server finished without providing a download file.",
                        retryable = true,
                    ),
                    remoteJobId = activeRemoteJobId,
                )

                val savedFiles = try {
                    downloadResultFiles(
                        baseUrl = baseUrl,
                        job = terminalJob,
                        title = currentTitle,
                        providerLabel = currentProvider,
                        savedIndividualByIndex = savedIndividualByIndex,
                        onProgress = onProgress,
                    )
                } catch (_: DownloadExpiredException) {
                    if (!recoveredOnce) {
                        recoveredOnce = true
                        activeInfoId = null
                        activeOptionIds = emptyList()
                        activeRemoteJobId = null
                        continue
                    }
                    return PipelineResult.Failed(
                        error = JobError(
                            code = ErrorCodes.EXPIRED,
                            message = "That download has expired.",
                            hint = "Your network connection may have changed. Try again.",
                            retryable = true,
                        ),
                        remoteJobId = activeRemoteJobId,
                    )
                }

                val primary = savedFiles.first()
                return PipelineResult.Completed(
                    jobId = terminalJob.id,
                    title = currentTitle.ifBlank { primary.filename },
                    providerLabel = currentProvider.ifBlank { terminalJob.provider },
                    primaryFile = primary,
                    files = savedFiles,
                    downloadPath = result.downloadPath,
                    expiresAt = result.expiresAt,
                )
            }
        } catch (e: CancellationException) {
            withContext(NonCancellable) {
                activeRemoteJobId?.let { jobId ->
                    withTimeoutOrNull(REMOTE_CANCEL_TIMEOUT_MS) {
                        apiClient.cancelJob(baseUrl, jobId)
                    }
                }
            }
            throw e
        } catch (e: SeraApiException) {
            return PipelineResult.Failed(e.apiError, activeRemoteJobId)
        } catch (e: DownloadHttpException) {
            return PipelineResult.Failed(
                error = JobError(
                    code = if (e.statusCode == 429) ErrorCodes.RATE_LIMITED else ErrorCodes.INTERNAL,
                    message = e.message ?: "Download failed (HTTP ${e.statusCode}).",
                    retryable = e.statusCode >= 500 || e.statusCode == 429,
                ),
                remoteJobId = activeRemoteJobId,
            )
        } catch (e: DiskWriteException) {
            return PipelineResult.Failed(
                error = JobError(
                    code = ErrorCodes.INTERNAL,
                    message = e.message ?: "Could not write download to device storage.",
                    hint = "Check available storage space and try again.",
                    retryable = false,
                ),
                remoteJobId = activeRemoteJobId,
            )
        } catch (e: IOException) {
            return PipelineResult.Failed(
                error = JobError(
                    code = ErrorCodes.NETWORK_ERROR,
                    message = e.message ?: "The download connection was interrupted.",
                    hint = "Check your connection and try again.",
                    retryable = true,
                ),
                remoteJobId = activeRemoteJobId,
            )
        } catch (e: Exception) {
            return PipelineResult.Failed(
                error = JobError(
                    code = ErrorCodes.INTERNAL,
                    message = e.message ?: "Something went wrong while saving the file.",
                    retryable = true,
                ),
                remoteJobId = activeRemoteJobId,
            )
        }
    }

    private suspend fun downloadResultFiles(
        baseUrl: String,
        job: Job,
        title: String,
        providerLabel: String,
        savedIndividualByIndex: MutableMap<Int, SavedMediaFile>,
        onProgress: suspend (PipelineProgress) -> Unit,
    ): List<SavedMediaFile> {
        val result = requireNotNull(job.result)
        val individualFiles = result.files?.takeIf { !result.isArchive && it.size > 1 }
        if (individualFiles != null) {
            val totalCount = individualFiles.size
            val allSized = individualFiles.all { it.sizeBytes > 0L }
            val totalKnownBytes = if (allSized) individualFiles.sumOf { it.sizeBytes } else 0L
            val fileBytesRead = LongArray(totalCount)
            val fileFractions = DoubleArray(totalCount)
            val fileSpeeds = DoubleArray(totalCount)
            var initialDone = 0
            for ((index, file) in individualFiles.withIndex()) {
                val alreadySaved = savedIndividualByIndex[index]
                if (alreadySaved != null) {
                    initialDone += 1
                    fileBytesRead[index] = if (allSized) file.sizeBytes else alreadySaved.sizeBytes
                    fileFractions[index] = 1.0
                }
            }
            val completedCount = AtomicInteger(initialDone)
            val progressLock = Any()
            val emitMutex = Mutex()
            val concurrency = maxConcurrentFiles.coerceAtLeast(1)
            val semaphore = Semaphore(concurrency)

            coroutineScope {
                val jobs = individualFiles.mapIndexedNotNull { index, file ->
                    if (index in savedIndividualByIndex) {
                        null
                    } else {
                        async {
                            semaphore.withPermit {
                                val savedFile = fileSaver.saveFile(
                                    baseUrl = baseUrl,
                                    downloadPath = file.downloadPath,
                                    filename = file.name,
                                    mimeType = file.mimeType,
                                    expectedSizeBytes = file.sizeBytes.takeIf { it > 0L },
                                ) { transfer ->
                                    val snapshot = synchronized(progressLock) {
                                        fileBytesRead[index] = if (allSized) {
                                            transfer.bytesRead.coerceIn(0L, file.sizeBytes)
                                        } else {
                                            transfer.bytesRead.coerceAtLeast(0L)
                                        }
                                        fileFractions[index] = when {
                                            file.sizeBytes > 0L -> (transfer.bytesRead.toDouble() / file.sizeBytes.toDouble())
                                                .coerceIn(0.0, 1.0)
                                            transfer.totalBytes > 0L -> (transfer.bytesRead.toDouble() / transfer.totalBytes.toDouble())
                                                .coerceIn(0.0, 1.0)
                                            else -> (transfer.percent.coerceIn(0, 100) / 100.0)
                                        }
                                        fileSpeeds[index] = transfer.speedBytesPerSecond?.takeIf { it > 0.0 } ?: 0.0
                                        buildAggregateProgress(
                                            jobId = job.id,
                                            title = title,
                                            providerLabel = providerLabel,
                                            totalCount = totalCount,
                                            allSized = allSized,
                                            totalKnownBytes = totalKnownBytes,
                                            fileBytesRead = fileBytesRead,
                                            fileFractions = fileFractions,
                                            fileSpeeds = fileSpeeds,
                                            completedFiles = completedCount.get(),
                                            fallbackEta = transfer.etaSeconds,
                                            transferTotalBytes = transfer.totalBytes,
                                        )
                                    }
                                    emitMutex.withLock {
                                        onProgress(snapshot)
                                    }
                                }
                                savedIndividualByIndex[index] = savedFile
                                val doneNow = completedCount.incrementAndGet()
                                val completionSnapshot = synchronized(progressLock) {
                                    if (allSized) {
                                        fileBytesRead[index] = file.sizeBytes
                                    }
                                    fileFractions[index] = 1.0
                                    fileSpeeds[index] = 0.0
                                    buildAggregateProgress(
                                        jobId = job.id,
                                        title = title,
                                        providerLabel = providerLabel,
                                        totalCount = totalCount,
                                        allSized = allSized,
                                        totalKnownBytes = totalKnownBytes,
                                        fileBytesRead = fileBytesRead,
                                        fileFractions = fileFractions,
                                        fileSpeeds = fileSpeeds,
                                        completedFiles = doneNow,
                                        fallbackEta = null,
                                        transferTotalBytes = file.sizeBytes,
                                    )
                                }
                                emitMutex.withLock {
                                    onProgress(completionSnapshot)
                                }
                            }
                        }
                    }
                }
                jobs.awaitAll()
            }
            return individualFiles.indices.map { index ->
                savedIndividualByIndex[index]
                    ?: throw IOException("Missing downloaded file at index $index.")
            }
        }

        val savedFile = fileSaver.saveFile(
            baseUrl = baseUrl,
            downloadPath = result.downloadPath,
            filename = result.filename,
            mimeType = result.mimeType,
            expectedSizeBytes = result.sizeBytes.takeIf { it > 0L },
        ) { transfer ->
            onProgress(
                PipelineProgress(
                    remoteJobId = job.id,
                    title = title,
                    providerLabel = providerLabel,
                    step = "Saving to device…",
                    percent = transfer.percent,
                    indeterminate = transfer.totalBytes <= 0L,
                    speedBytesPerSecond = transfer.speedBytesPerSecond,
                    etaSeconds = transfer.etaSeconds,
                ),
            )
        }
        return listOf(savedFile)
    }

    private fun pickOptionsForTask(info: MediaInfo, task: DownloadTaskRecord): List<String> {
        val targetItems = if (task.selectedItemIndices.isNotEmpty()) {
            val indexSet = task.selectedItemIndices.toSet()
            info.items.filter { it.index in indexSet }.ifEmpty { info.items }
        } else {
            val selectedIds = SelectionLogic.selectItemsUpToMax(info.items, task.maxItemsPerJob)
            info.items.filter { it.id in selectedIds }
        }
        val limit = task.maxItemsPerJob?.takeIf { it > 0 } ?: MAX_SELECTED_ITEMS
        val cappedItems = targetItems.take(limit)
        return cappedItems.mapNotNull { item ->
            SelectionLogic.optionForItem(item, task.selectedKind, task.selectedQualityLabel)?.id
        }.distinct()
    }

    private fun isRecoverableExpiry(exception: SeraApiException): Boolean {
        val code = exception.apiError.code
        return code == ErrorCodes.EXPIRED ||
            code == ErrorCodes.NOT_FOUND ||
            exception.httpStatus == 404 ||
            exception.httpStatus == 410
    }

    private fun shouldRecoverJob(job: Job): Boolean {
        if (job.state == JobState.EXPIRED) return true
        if (job.state == JobState.FAILED) {
            val code = job.error?.code
            return code == ErrorCodes.EXPIRED || code == ErrorCodes.NOT_FOUND
        }
        return false
    }

    private fun stepFallback(state: JobState): String = when (state) {
        JobState.QUEUED -> "Queued"
        JobState.RESOLVING -> "Resolving…"
        JobState.DOWNLOADING -> "Downloading…"
        JobState.MERGING -> "Merging streams…"
        JobState.CONVERTING -> "Converting…"
        JobState.PACKAGING -> "Packaging…"
        JobState.FINALIZING -> "Finalizing…"
        JobState.READY -> "Ready"
        JobState.FAILED -> "Failed"
        JobState.CANCELLED -> "Cancelled"
        JobState.EXPIRED -> "Expired"
        JobState.UNKNOWN -> "Working…"
    }

    private fun buildAggregateProgress(
        jobId: String,
        title: String,
        providerLabel: String,
        totalCount: Int,
        allSized: Boolean,
        totalKnownBytes: Long,
        fileBytesRead: LongArray,
        fileFractions: DoubleArray,
        fileSpeeds: DoubleArray,
        completedFiles: Int,
        fallbackEta: Double?,
        transferTotalBytes: Long,
    ): PipelineProgress {
        var speedSum = 0.0
        for (speed in fileSpeeds) {
            if (speed > 0.0) speedSum += speed
        }
        val aggregateSpeed = speedSum.takeIf { it > 0.0 }
        val displayFile = (completedFiles + 1).coerceAtMost(totalCount)
        val overallPct: Int
        val overallEta: Double?
        val indeterminate: Boolean
        if (allSized && totalKnownBytes > 0L) {
            var overallBytes = 0L
            for (bytes in fileBytesRead) {
                overallBytes += bytes
            }
            val clampedBytes = overallBytes.coerceIn(0L, totalKnownBytes)
            overallPct = ((clampedBytes.toDouble() / totalKnownBytes.toDouble()) * 100.0)
                .roundToInt()
                .coerceIn(0, 100)
            overallEta = if (aggregateSpeed != null && aggregateSpeed > 0.0) {
                (totalKnownBytes - clampedBytes).coerceAtLeast(0L).toDouble() / aggregateSpeed
            } else {
                fallbackEta
            }
            indeterminate = false
        } else {
            var fractionSum = 0.0
            for (fraction in fileFractions) {
                fractionSum += fraction
            }
            overallPct = ((fractionSum / totalCount.toDouble()) * 100.0)
                .roundToInt()
                .coerceIn(0, 100)
            overallEta = fallbackEta
            indeterminate = transferTotalBytes <= 0L && completedFiles == 0 && overallPct == 0
        }
        return PipelineProgress(
            remoteJobId = jobId,
            title = title,
            providerLabel = providerLabel,
            step = "Saving file $displayFile of $totalCount…",
            percent = overallPct,
            indeterminate = indeterminate,
            speedBytesPerSecond = aggregateSpeed,
            etaSeconds = overallEta,
            currentFile = displayFile,
            totalFiles = totalCount,
        )
    }

    companion object {
        internal const val DEFAULT_MAX_CONCURRENT_FILES = 3
        private const val REMOTE_CANCEL_TIMEOUT_MS = 4_000L
    }
}
