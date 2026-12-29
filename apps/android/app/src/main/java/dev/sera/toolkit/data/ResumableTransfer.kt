package dev.sera.toolkit.data

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.isActive
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.ResponseBody
import java.io.IOException
import java.net.UnknownServiceException
import javax.net.ssl.SSLException
import kotlin.math.roundToInt

class ResumableDownloader(
    private val httpClient: OkHttpClient,
    private val parallelHttpClient: OkHttpClient = httpClient,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val sleeper: suspend (Long) -> Unit = { delay(it) },
    private val maxResumeAttempts: Int = DEFAULT_MAX_RESUME_ATTEMPTS,
    private val maxTotalResumes: Int = DEFAULT_MAX_TOTAL_RESUMES,
    private val nowMillis: () -> Long = { System.nanoTime() / 1_000_000L },
    private val parallelMinSizeBytes: Long = DEFAULT_PARALLEL_MIN_SIZE_BYTES,
) {
    private val parallelDownloader = ParallelRangeDownloader(
        parallelHttpClient = parallelHttpClient,
        ioDispatcher = ioDispatcher,
        sleeper = sleeper,
        maxResumeAttempts = maxResumeAttempts,
        maxTotalResumes = maxTotalResumes,
        nowMillis = nowMillis,
        parallelMinSizeBytes = parallelMinSizeBytes,
        streamBody = ::streamBody,
        flushSink = ::flushSink,
    )

    suspend fun downloadToSink(
        url: String,
        sink: ResumableByteSink,
        expectedSizeBytes: Long? = null,
        parallelConnections: Int = 1,
        onProgress: suspend (TransferProgress) -> Unit = {},
    ): Long {
        val targetConnections = parallelConnections.coerceIn(1, MAX_PARALLEL_CONNECTIONS)
        if (
            targetConnections > 1 &&
            sink.supportsPositionalWrite &&
            expectedSizeBytes != null &&
            expectedSizeBytes >= parallelMinSizeBytes
        ) {
            return downloadParallelOrFallback(
                url = url,
                sink = sink,
                expectedSizeBytes = expectedSizeBytes,
                connections = targetConnections,
                onProgress = onProgress,
            )
        }
        return downloadSingleStream(
            url = url,
            sink = sink,
            expectedSizeBytes = expectedSizeBytes,
            onProgress = onProgress,
        )
    }

    private suspend fun downloadParallelOrFallback(
        url: String,
        sink: ResumableByteSink,
        expectedSizeBytes: Long,
        connections: Int,
        onProgress: suspend (TransferProgress) -> Unit,
    ): Long {
        val outcome = parallelDownloader.attemptParallel(
            url = url,
            sink = sink,
            expectedSizeBytes = expectedSizeBytes,
            connections = connections,
            onProgress = onProgress,
        )
        return when (outcome) {
            is StreamZeroOutcome.Completed -> outcome.bytesWritten
            is StreamZeroOutcome.ContinueSingle -> {
                if (outcome.needsReset) {
                    resetSink(sink)
                }
                val delayMs = outcome.delayBeforeNextMs
                if (delayMs != null && delayMs > 0L) {
                    sleeper(delayMs)
                }
                downloadSingleStream(
                    url = url,
                    sink = sink,
                    expectedSizeBytes = outcome.knownTotalBytes.takeIf { it > 0L } ?: expectedSizeBytes,
                    initialBytesWritten = outcome.bytesWritten,
                    initialKnownTotalBytes = outcome.knownTotalBytes,
                    initialValidator = outcome.ifRangeValidator,
                    initialTotalResumes = outcome.initialTotalResumes,
                    initialStallAttempts = outcome.initialStallAttempts,
                    onProgress = onProgress,
                )
            }
        }
    }

    private suspend fun downloadSingleStream(
        url: String,
        sink: ResumableByteSink,
        expectedSizeBytes: Long? = null,
        initialBytesWritten: Long = 0L,
        initialKnownTotalBytes: Long = -1L,
        initialValidator: String? = null,
        initialTotalResumes: Int = 0,
        initialStallAttempts: Int = 0,
        onProgress: suspend (TransferProgress) -> Unit = {},
    ): Long {
        var bytesWritten = initialBytesWritten
        var knownTotalBytes = initialKnownTotalBytes.takeIf { it > 0L }
            ?: expectedSizeBytes?.takeIf { it > 0L }
            ?: -1L
        var ifRangeValidator = initialValidator
        var consecutiveStallAttempts = initialStallAttempts
        var totalResumes = initialTotalResumes

        while (true) {
            currentCoroutineContext().ensureActive()
            val bytesBeforeAttempt = bytesWritten
            var retryDelayOverrideMs: Long? = null
            var lastRetryableStatus: Int? = null
            val requestBuilder = Request.Builder()
                .url(url)
                .header("Accept-Encoding", "identity")
                .get()
            if (bytesWritten > 0L) {
                requestBuilder.header("Range", "bytes=$bytesWritten-")
                if (!ifRangeValidator.isNullOrBlank()) {
                    requestBuilder.header("If-Range", ifRangeValidator)
                }
            }
            val request = requestBuilder.build()

            try {
                val call = httpClient.newCall(request)
                val completed = withCallCancellation(call) {
                    val response = call.awaitResponse()
                    response.use { res ->
                        when (res.code) {
                            404, 410 -> throw DownloadExpiredException("Download expired on server.")
                            429, 502, 503, 504 -> {
                                lastRetryableStatus = res.code
                                val retryAfterSeconds = SeraApiClient.parseRetryAfterSeconds(res.header("Retry-After"))
                                retryDelayOverrideMs = retryAfterSeconds?.times(1_000L)?.coerceIn(0L, MAX_RETRY_AFTER_MS)
                                false
                            }
                            416 -> {
                                val rangeTotal = TransferHeaderParser.parseTotalFromUnsatisfiableRange(
                                    res.header("Content-Range"),
                                )
                                if (rangeTotal != null) {
                                    if (bytesWritten == rangeTotal) {
                                        knownTotalBytes = rangeTotal
                                        true
                                    } else {
                                        resetSink(sink)
                                        bytesWritten = 0L
                                        knownTotalBytes = rangeTotal.takeIf { it > 0L } ?: -1L
                                        ifRangeValidator = null
                                        false
                                    }
                                } else if (knownTotalBytes > 0L && bytesWritten == knownTotalBytes) {
                                    true
                                } else {
                                    resetSink(sink)
                                    bytesWritten = 0L
                                    knownTotalBytes = -1L
                                    ifRangeValidator = null
                                    false
                                }
                            }
                            206 -> {
                                val rangeInfo = TransferHeaderParser.parseContentRange(res.header("Content-Range"))
                                if (rangeInfo == null || rangeInfo.start != bytesWritten) {
                                    resetSink(sink)
                                    bytesWritten = 0L
                                    knownTotalBytes = -1L
                                    ifRangeValidator = null
                                    false
                                } else {
                                    if (rangeInfo.total != null && rangeInfo.total > 0L) {
                                        knownTotalBytes = rangeInfo.total
                                    }
                                    if (ifRangeValidator == null) {
                                        ifRangeValidator = TransferHeaderParser.extractValidator(res)
                                    }
                                    val body = res.body ?: throw IOException("Empty response body.")
                                    val contentLength = body.contentLength()
                                    val expectedEnd = if (knownTotalBytes > 0L) {
                                        knownTotalBytes
                                    } else if (contentLength > 0L) {
                                        bytesWritten + contentLength
                                    } else {
                                        -1L
                                    }
                                    streamBody(
                                        body = body,
                                        sink = sink,
                                        startOffset = bytesWritten,
                                        seekBeforeWrite = true,
                                        totalBytes = expectedEnd,
                                        onBytesWritten = { bytesWritten = it },
                                        onProgress = onProgress,
                                    )
                                    expectedEnd <= 0L || bytesWritten >= expectedEnd
                                }
                            }
                            200 -> {
                                if (bytesWritten > 0L) {
                                    resetSink(sink)
                                    bytesWritten = 0L
                                    knownTotalBytes = -1L
                                }
                                ifRangeValidator = TransferHeaderParser.extractValidator(res)
                                val body = res.body ?: throw IOException("Empty response body.")
                                val contentLength = body.contentLength()
                                if (contentLength > 0L) {
                                    knownTotalBytes = contentLength
                                }
                                streamBody(
                                    body = body,
                                    sink = sink,
                                    startOffset = 0L,
                                    seekBeforeWrite = false,
                                    totalBytes = knownTotalBytes,
                                    onBytesWritten = { bytesWritten = it },
                                    onProgress = onProgress,
                                )
                                knownTotalBytes <= 0L || bytesWritten >= knownTotalBytes
                            }
                            else -> throw DownloadHttpException(res.code, "Download failed (HTTP ${res.code}).")
                        }
                    }
                }

                if (completed) {
                    flushSink(sink)
                    val finalTotal = if (knownTotalBytes > 0L) knownTotalBytes else bytesWritten
                    onProgress(
                        TransferProgress(
                            percent = 100,
                            bytesRead = bytesWritten,
                            totalBytes = finalTotal,
                        ),
                    )
                    return bytesWritten
                }

                val madeProgress = bytesWritten > bytesBeforeAttempt
                if (madeProgress) {
                    consecutiveStallAttempts = 0
                }
                if ((!madeProgress && consecutiveStallAttempts >= maxResumeAttempts) || totalResumes >= maxTotalResumes) {
                    val status = lastRetryableStatus
                    if (status != null) {
                        throw DownloadHttpException(status, "Download failed (HTTP $status).")
                    }
                    throw IOException("Download interrupted before completion.")
                }
                if (!madeProgress) {
                    consecutiveStallAttempts += 1
                }
                totalResumes += 1
                sleeper(retryDelayOverrideMs ?: TransferHeaderParser.backoffMillis(consecutiveStallAttempts.coerceAtLeast(1)))
            } catch (e: CancellationException) {
                throw e
            } catch (e: DownloadExpiredException) {
                throw e
            } catch (e: DownloadHttpException) {
                throw e
            } catch (e: DiskWriteException) {
                throw e
            } catch (e: SSLException) {
                throw e
            } catch (e: UnknownServiceException) {
                throw e
            } catch (e: IOException) {
                if (!currentCoroutineContext().isActive) {
                    throw CancellationException("Download cancelled", e)
                }
                val madeProgress = bytesWritten > bytesBeforeAttempt
                if (madeProgress) {
                    consecutiveStallAttempts = 0
                }
                if ((!madeProgress && consecutiveStallAttempts >= maxResumeAttempts) || totalResumes >= maxTotalResumes) {
                    throw e
                }
                if (!madeProgress) {
                    consecutiveStallAttempts += 1
                }
                totalResumes += 1
                sleeper(TransferHeaderParser.backoffMillis(consecutiveStallAttempts.coerceAtLeast(1)))
            }
        }
    }

    private suspend fun resetSink(sink: ResumableByteSink) = withContext(ioDispatcher) {
        try {
            sink.reset()
        } catch (e: IOException) {
            throw DiskWriteException("Failed to reset destination file.", e)
        }
    }

    private suspend fun flushSink(sink: ResumableByteSink) = withContext(ioDispatcher) {
        try {
            sink.flush()
        } catch (e: IOException) {
            throw DiskWriteException("Failed to flush downloaded file to storage.", e)
        }
    }

    private suspend fun streamBody(
        body: ResponseBody,
        sink: ResumableByteSink,
        startOffset: Long,
        seekBeforeWrite: Boolean,
        totalBytes: Long,
        onBytesWritten: (Long) -> Unit,
        onProgress: suspend (TransferProgress) -> Unit,
    ): Long = withContext(ioDispatcher) {
        if (seekBeforeWrite) {
            try {
                sink.seek(startOffset)
            } catch (e: IOException) {
                throw DiskWriteException("Failed to seek destination file.", e)
            }
        }
        var bytesWritten = startOffset
        val sessionStartAt = nowMillis()
        var lastNotifyAt = sessionStartAt
        var hasNotified = false
        var flushedFirst = false
        val speedEstimator = SlidingWindowSpeedEstimator(startAtMs = sessionStartAt)
        val directBuf = DirectBufferPool.acquire(DIRECT_BUFFER_SIZE)

        val source = body.source()
        try {
            var eof = false
            while (!eof) {
                currentCoroutineContext().ensureActive()
                directBuf.clear()
                var readError: IOException? = null
                while (directBuf.hasRemaining()) {
                    currentCoroutineContext().ensureActive()
                    val read = try {
                        source.read(directBuf)
                    } catch (e: IOException) {
                        readError = e
                        break
                    }
                    if (read == -1) {
                        eof = true
                        break
                    }
                    if (read == 0 || !flushedFirst) {
                        break
                    }
                }
                val bufferedBytes = directBuf.position()
                if (bufferedBytes > 0 && (readError == null || currentCoroutineContext().isActive)) {
                    flushedFirst = true
                    directBuf.flip()
                    try {
                        sink.write(directBuf)
                    } catch (e: IOException) {
                        throw DiskWriteException("Failed to write downloaded data to storage.", e)
                    }
                    bytesWritten += bufferedBytes
                    onBytesWritten(bytesWritten)

                    val now = nowMillis()
                    val speed = speedEstimator.record(now, bufferedBytes.toLong())
                    if (!hasNotified || now - lastNotifyAt >= PROGRESS_THROTTLE_MS || (totalBytes > 0L && bytesWritten >= totalBytes)) {
                        hasNotified = true
                        lastNotifyAt = now
                        val eta = if (speed != null && speed > 0.0 && totalBytes > bytesWritten) {
                            (totalBytes - bytesWritten).toDouble() / speed
                        } else {
                            null
                        }
                        val pct = if (totalBytes > 0L) {
                            ((bytesWritten.toDouble() / totalBytes.toDouble()) * 100.0)
                                .roundToInt()
                                .coerceIn(0, 100)
                        } else {
                            0
                        }
                        onProgress(
                            TransferProgress(
                                percent = pct,
                                bytesRead = bytesWritten,
                                totalBytes = totalBytes,
                                speedBytesPerSecond = speed,
                                etaSeconds = eta,
                            ),
                        )
                    }
                }
                if (readError != null) {
                    throw readError
                }
            }
        } finally {
            runCatching { source.close() }
            DirectBufferPool.release(directBuf)
        }
        bytesWritten
    }

    companion object {
        internal const val DIRECT_BUFFER_SIZE = 256 * 1024
        internal const val DEFAULT_PARALLEL_MIN_SIZE_BYTES = 4L * 1024L * 1024L
        internal const val DEFAULT_PARALLEL_FOUR_WAY_MIN_SIZE_BYTES = 12L * 1024L * 1024L
        internal const val WORK_STEALING_CHUNK_BYTES = 2L * 1024L * 1024L
        private const val MAX_PARALLEL_CONNECTIONS = 8
        internal const val PROGRESS_THROTTLE_MS = 200L
        private const val DEFAULT_MAX_RESUME_ATTEMPTS = 5
        private const val DEFAULT_MAX_TOTAL_RESUMES = 40
        internal const val MAX_RETRY_AFTER_MS = 60_000L
    }
}
