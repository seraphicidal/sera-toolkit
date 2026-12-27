package dev.sera.toolkit.data

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.isActive
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import okhttp3.Call
import okhttp3.Callback
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody
import java.io.IOException
import java.net.UnknownServiceException
import java.nio.ByteBuffer
import java.nio.channels.FileChannel
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import javax.net.ssl.SSLException
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlin.math.roundToInt

class DownloadExpiredException(message: String) : IOException(message)

class DownloadHttpException(val statusCode: Int, message: String) : IOException(message)

class DiskWriteException(message: String, cause: Throwable? = null) : IOException(message, cause)

data class TransferProgress(
    val percent: Int,
    val bytesRead: Long,
    val totalBytes: Long,
    val speedBytesPerSecond: Double? = null,
    val etaSeconds: Double? = null,
)

interface ResumableByteSink : AutoCloseable {
    fun write(buffer: ByteArray, length: Int)

    fun write(buffer: ByteBuffer) {
        if (!buffer.hasRemaining()) return
        if (buffer.hasArray()) {
            val offset = buffer.arrayOffset() + buffer.position()
            val remaining = buffer.remaining()
            if (offset == 0) {
                write(buffer.array(), remaining)
                buffer.position(buffer.limit())
            } else {
                val copy = ByteArray(remaining)
                buffer.get(copy)
                write(copy, remaining)
            }
            return
        }
        val chunkSize = minOf(buffer.remaining(), FALLBACK_COPY_BUFFER_SIZE)
        val temp = ByteArray(chunkSize)
        while (buffer.hasRemaining()) {
            val toRead = minOf(buffer.remaining(), temp.size)
            buffer.get(temp, 0, toRead)
            write(temp, toRead)
        }
    }

    val supportsPositionalWrite: Boolean
        get() = false

    fun writeAt(offset: Long, buffer: ByteBuffer) {
        throw UnsupportedOperationException("Positional writes are not supported by this sink.")
    }

    fun seek(offset: Long)
    fun reset()
    fun flush()

    companion object {
        private const val FALLBACK_COPY_BUFFER_SIZE = 64 * 1024
    }
}

class FileChannelSink(
    private val channel: FileChannel,
    override val supportsPositionalWrite: Boolean = true,
) : ResumableByteSink {
    override fun write(buffer: ByteArray, length: Int) {
        write(ByteBuffer.wrap(buffer, 0, length))
    }

    override fun write(buffer: ByteBuffer) {
        while (buffer.hasRemaining()) {
            channel.write(buffer)
        }
    }

    override fun writeAt(offset: Long, buffer: ByteBuffer) {
        var pos = offset
        while (buffer.hasRemaining()) {
            val written = channel.write(buffer, pos)
            if (written <= 0) {
                throw IOException("Zero-byte positional write to file channel.")
            }
            pos += written
        }
    }

    override fun seek(offset: Long) {
        channel.position(offset)
        channel.truncate(offset)
    }

    override fun reset() {
        channel.truncate(0L)
        channel.position(0L)
    }

    override fun flush() {
        channel.force(false)
    }

    override fun close() {
        channel.close()
    }
}

internal class SlidingWindowSpeedEstimator(
    private val startAtMs: Long,
    private val windowMs: Long = DEFAULT_WINDOW_MS,
    private val minElapsedMs: Long = DEFAULT_MIN_ELAPSED_MS,
    private val ewmaAlpha: Double = DEFAULT_EWMA_ALPHA,
) {
    private val bucketTimestamps = LongArray(BUCKET_CAPACITY)
    private val bucketBytes = LongArray(BUCKET_CAPACITY)
    private var head = 0
    private var count = 0
    private var windowBytes = 0L
    private var smoothedSpeed: Double? = null

    @Synchronized
    fun record(nowMs: Long, deltaBytes: Long): Double? {
        val clampedNow = nowMs.coerceAtLeast(startAtMs)
        val cutoff = clampedNow - windowMs
        while (count > 0 && bucketTimestamps[head] < cutoff) {
            windowBytes -= bucketBytes[head]
            head = (head + 1) % BUCKET_CAPACITY
            count -= 1
        }
        if (deltaBytes > 0L) {
            if (count > 0) {
                val lastIndex = (head + count - 1) % BUCKET_CAPACITY
                if (clampedNow - bucketTimestamps[lastIndex] < BUCKET_GRANULARITY_MS) {
                    bucketBytes[lastIndex] += deltaBytes
                    windowBytes += deltaBytes
                } else {
                    appendBucket(clampedNow, deltaBytes)
                }
            } else {
                appendBucket(clampedNow, deltaBytes)
            }
        }
        val totalElapsedMs = clampedNow - startAtMs
        if (totalElapsedMs < minElapsedMs) {
            return null
        }
        if (windowBytes <= 0L) {
            smoothedSpeed = 0.0
            return 0.0
        }
        val effectiveSpanMs = totalElapsedMs.coerceAtMost(windowMs).coerceAtLeast(1L)
        val windowSpeed = (windowBytes.toDouble() * 1_000.0) / effectiveSpanMs.toDouble()
        val prev = smoothedSpeed
        val next = if (prev == null || prev <= 0.0) {
            windowSpeed
        } else {
            ewmaAlpha * windowSpeed + (1.0 - ewmaAlpha) * prev
        }
        smoothedSpeed = next
        return next
    }

    private fun appendBucket(timestampMs: Long, bytes: Long) {
        if (count == BUCKET_CAPACITY) {
            windowBytes -= bucketBytes[head]
            head = (head + 1) % BUCKET_CAPACITY
            count -= 1
        }
        val tail = (head + count) % BUCKET_CAPACITY
        bucketTimestamps[tail] = timestampMs
        bucketBytes[tail] = bytes
        count += 1
        windowBytes += bytes
    }

    companion object {
        const val DEFAULT_WINDOW_MS = 2_500L
        const val DEFAULT_MIN_ELAPSED_MS = 250L
        const val DEFAULT_EWMA_ALPHA = 0.45
        private const val BUCKET_GRANULARITY_MS = 50L
        private const val BUCKET_CAPACITY = 64
    }
}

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
    private class ParallelValidatorChangedException : IOException("Remote file changed during parallel download.")

    private data class ByteRangeChunk(
        val start: Long,
        val end: Long,
    )

    private sealed interface StreamZeroOutcome {
        data class Completed(val bytesWritten: Long) : StreamZeroOutcome
        data class ContinueSingle(
            val bytesWritten: Long,
            val knownTotalBytes: Long,
            val ifRangeValidator: String?,
            val needsReset: Boolean = false,
            val delayBeforeNextMs: Long? = null,
            val initialTotalResumes: Int = 0,
            val initialStallAttempts: Int = 0,
        ) : StreamZeroOutcome
    }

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
        val initialChunkSize = (expectedSizeBytes / connections).coerceAtLeast(1L)
        val requestedChunk0End = (initialChunkSize - 1L).coerceAtMost(expectedSizeBytes - 1L)
        val request0 = Request.Builder()
            .url(url)
            .header("Accept-Encoding", "identity")
            .header("Range", "bytes=0-$requestedChunk0End")
            .get()
            .build()

        val outcome: StreamZeroOutcome = try {
            val call0 = parallelHttpClient.newCall(request0)
            withCallCancellation(call0) {
                val res0 = call0.awaitResponse()
                try {
                    when (res0.code) {
                        404, 410 -> throw DownloadExpiredException("Download expired on server.")
                        429, 502, 503, 504 -> {
                            val retryAfterSeconds = SeraApiClient.parseRetryAfterSeconds(res0.header("Retry-After"))
                            val delayMs = retryAfterSeconds?.times(1_000L)?.coerceIn(0L, MAX_RETRY_AFTER_MS)
                                ?: backoffMillis(1)
                            StreamZeroOutcome.ContinueSingle(
                                bytesWritten = 0L,
                                knownTotalBytes = expectedSizeBytes,
                                ifRangeValidator = null,
                                delayBeforeNextMs = delayMs,
                                initialTotalResumes = 1,
                                initialStallAttempts = 1,
                            )
                        }
                        200 -> {
                            handleStreamZeroFallback200(
                                res = res0,
                                sink = sink,
                                onProgress = onProgress,
                            )
                        }
                        206 -> {
                            handleStreamZero206(
                                url = url,
                                call0 = call0,
                                res0 = res0,
                                sink = sink,
                                expectedSizeBytes = expectedSizeBytes,
                                connections = connections,
                                onProgress = onProgress,
                            )
                        }
                        else -> throw DownloadHttpException(
                            res0.code,
                            "Download failed (HTTP ${res0.code}).",
                        )
                    }
                } finally {
                    runCatching { res0.close() }
                }
            }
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
        } catch (_: ParallelValidatorChangedException) {
            StreamZeroOutcome.ContinueSingle(
                bytesWritten = 0L,
                knownTotalBytes = -1L,
                ifRangeValidator = null,
                needsReset = true,
            )
        } catch (e: IOException) {
            if (!currentCoroutineContext().isActive) {
                throw CancellationException("Download cancelled", e)
            }
            StreamZeroOutcome.ContinueSingle(
                bytesWritten = 0L,
                knownTotalBytes = -1L,
                ifRangeValidator = null,
                delayBeforeNextMs = backoffMillis(1),
                initialTotalResumes = 1,
                initialStallAttempts = 1,
                needsReset = true,
            )
        }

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

    private suspend fun handleStreamZeroFallback200(
        res: Response,
        sink: ResumableByteSink,
        onProgress: suspend (TransferProgress) -> Unit,
    ): StreamZeroOutcome {
        val validator = extractValidator(res)
        val body = res.body ?: throw IOException("Empty response body.")
        val contentLength = body.contentLength()
        val knownTotal = if (contentLength > 0L) contentLength else -1L
        var bytesWritten = 0L
        try {
            streamBody(
                body = body,
                sink = sink,
                startOffset = 0L,
                seekBeforeWrite = false,
                totalBytes = knownTotal,
                onBytesWritten = { bytesWritten = it },
                onProgress = onProgress,
            )
        } catch (e: CancellationException) {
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
            return StreamZeroOutcome.ContinueSingle(
                bytesWritten = bytesWritten,
                knownTotalBytes = knownTotal,
                ifRangeValidator = validator,
                delayBeforeNextMs = backoffMillis(1),
                initialTotalResumes = 1,
                initialStallAttempts = if (bytesWritten > 0L) 0 else 1,
            )
        }
        if (knownTotal <= 0L || bytesWritten >= knownTotal) {
            flushSink(sink)
            val finalTotal = if (knownTotal > 0L) knownTotal else bytesWritten
            onProgress(
                TransferProgress(
                    percent = 100,
                    bytesRead = bytesWritten,
                    totalBytes = finalTotal,
                ),
            )
            return StreamZeroOutcome.Completed(bytesWritten)
        }
        return StreamZeroOutcome.ContinueSingle(
            bytesWritten = bytesWritten,
            knownTotalBytes = knownTotal,
            ifRangeValidator = validator,
            delayBeforeNextMs = backoffMillis(1),
            initialTotalResumes = 1,
        )
    }

    private suspend fun handleStreamZero206(
        url: String,
        call0: Call,
        res0: Response,
        sink: ResumableByteSink,
        expectedSizeBytes: Long,
        connections: Int,
        onProgress: suspend (TransferProgress) -> Unit,
    ): StreamZeroOutcome {
        val rangeInfo = parseContentRange(res0.header("Content-Range"))
        val strongEtag = extractStrongEtag(res0)
        val acceptRanges = res0.header("Accept-Ranges")
        val acceptRangesAllowed = acceptRanges == null || acceptRanges.contains("bytes", ignoreCase = true)

        val actualTotal = rangeInfo?.total
        val eligibleForParallel = rangeInfo != null &&
            rangeInfo.start == 0L &&
            actualTotal != null &&
            actualTotal >= parallelMinSizeBytes &&
            actualTotal == expectedSizeBytes &&
            strongEtag != null &&
            rangeInfo.end < actualTotal - 1L &&
            acceptRangesAllowed

        if (!eligibleForParallel) {
            if (rangeInfo == null || rangeInfo.start != 0L) {
                return StreamZeroOutcome.ContinueSingle(
                    bytesWritten = 0L,
                    knownTotalBytes = -1L,
                    ifRangeValidator = null,
                    needsReset = true,
                )
            }
            val validator = extractValidator(res0)
            val body = res0.body ?: throw IOException("Empty response body.")
            val knownTotal = rangeInfo.total?.takeIf { it > 0L } ?: -1L
            var bytesWritten = 0L
            try {
                streamBody(
                    body = body,
                    sink = sink,
                    startOffset = 0L,
                    seekBeforeWrite = false,
                    totalBytes = knownTotal,
                    onBytesWritten = { bytesWritten = it },
                    onProgress = onProgress,
                )
            } catch (e: CancellationException) {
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
                return StreamZeroOutcome.ContinueSingle(
                    bytesWritten = bytesWritten,
                    knownTotalBytes = knownTotal,
                    ifRangeValidator = validator,
                    delayBeforeNextMs = backoffMillis(1),
                    initialTotalResumes = 1,
                    initialStallAttempts = if (bytesWritten > 0L) 0 else 1,
                )
            }
            if (knownTotal > 0L && bytesWritten >= knownTotal) {
                flushSink(sink)
                onProgress(
                    TransferProgress(
                        percent = 100,
                        bytesRead = bytesWritten,
                        totalBytes = knownTotal,
                    ),
                )
                return StreamZeroOutcome.Completed(bytesWritten)
            }
            return StreamZeroOutcome.ContinueSingle(
                bytesWritten = bytesWritten,
                knownTotalBytes = knownTotal,
                ifRangeValidator = validator,
            )
        }

        val chunk0End = rangeInfo.end
        val remainingStart = chunk0End + 1L
        val remainingBytes = actualTotal - remainingStart
        val extraWorkers = minOf((connections - 1).toLong(), remainingBytes).toInt().coerceAtLeast(1)
        val extraChunks = buildList(extraWorkers) {
            var cursor = remainingStart
            val baseSize = remainingBytes / extraWorkers
            val remainder = remainingBytes % extraWorkers
            for (idx in 0 until extraWorkers) {
                val len = baseSize + if (idx < remainder) 1L else 0L
                val end = cursor + len - 1L
                add(ByteRangeChunk(start = cursor, end = end))
                cursor = end + 1L
            }
        }

        val startAtMs = nowMillis()
        val totalBytesRead = AtomicLong(0L)
        val lastNotifyAtMs = AtomicLong(startAtMs)
        val hasNotified = AtomicBoolean(false)
        val speedEstimator = SlidingWindowSpeedEstimator(startAtMs = startAtMs)
        val progressMutex = Mutex()

        suspend fun reportParallelProgress(deltaBytes: Long) {
            val readSoFar = totalBytesRead.addAndGet(deltaBytes)
            val now = nowMillis()
            val speed = speedEstimator.record(now, deltaBytes)
            val prevNotify = lastNotifyAtMs.get()
            val shouldNotify = !hasNotified.get() ||
                (now - prevNotify >= PROGRESS_THROTTLE_MS && lastNotifyAtMs.compareAndSet(prevNotify, now))
            if (!shouldNotify) return
            if (!hasNotified.getAndSet(true)) {
                lastNotifyAtMs.set(now)
            }
            val clampedRead = readSoFar.coerceAtMost(actualTotal)
            val eta = if (speed != null && speed > 0.0 && actualTotal > clampedRead) {
                (actualTotal - clampedRead).toDouble() / speed
            } else {
                null
            }
            val pct = ((clampedRead.toDouble() / actualTotal.toDouble()) * 100.0)
                .roundToInt()
                .coerceIn(0, 100)
            progressMutex.withLock {
                onProgress(
                    TransferProgress(
                        percent = pct,
                        bytesRead = clampedRead,
                        totalBytes = actualTotal,
                        speedBytesPerSecond = speed,
                        etaSeconds = eta,
                    ),
                )
            }
        }

        coroutineScope {
            val worker0 = async(ioDispatcher) {
                val directBuf = ByteBuffer.allocateDirect(DIRECT_BUFFER_SIZE)
                var chunk0Offset = 0L
                var chunk0Error: IOException? = null
                try {
                    withCallCancellation(call0) {
                        res0.use { initialRes ->
                            val body0 = initialRes.body ?: throw IOException("Empty response body.")
                            streamPositionalBody(
                                body = body0,
                                sink = sink,
                                startOffset = 0L,
                                chunkEnd = chunk0End,
                                directBuf = directBuf,
                                onOffsetUpdated = { chunk0Offset = it },
                                onChunkWritten = { delta -> reportParallelProgress(delta) },
                            )
                        }
                    }
                } catch (e: CancellationException) {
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
                    chunk0Error = e
                }
                if (chunk0Offset <= chunk0End) {
                    if (chunk0Error != null) {
                        sleeper(backoffMillis(1))
                    }
                    downloadChunkRange(
                        url = url,
                        sink = sink,
                        initialStart = chunk0Offset,
                        chunkEnd = chunk0End,
                        expectedTotal = actualTotal,
                        strongEtag = strongEtag,
                        directBuf = directBuf,
                        initialTotalResumes = if (chunk0Error != null) 1 else 0,
                        onChunkWritten = { delta -> reportParallelProgress(delta) },
                    )
                }
            }

            val siblingWorkers = extraChunks.map { chunk ->
                async(ioDispatcher) {
                    val directBuf = ByteBuffer.allocateDirect(DIRECT_BUFFER_SIZE)
                    downloadChunkRange(
                        url = url,
                        sink = sink,
                        initialStart = chunk.start,
                        chunkEnd = chunk.end,
                        expectedTotal = actualTotal,
                        strongEtag = strongEtag,
                        directBuf = directBuf,
                        initialTotalResumes = 0,
                        onChunkWritten = { delta -> reportParallelProgress(delta) },
                    )
                }
            }

            worker0.await()
            siblingWorkers.awaitAll()
        }

        flushSink(sink)
        onProgress(
            TransferProgress(
                percent = 100,
                bytesRead = actualTotal,
                totalBytes = actualTotal,
            ),
        )
        return StreamZeroOutcome.Completed(actualTotal)
    }

    private suspend fun downloadChunkRange(
        url: String,
        sink: ResumableByteSink,
        initialStart: Long,
        chunkEnd: Long,
        expectedTotal: Long,
        strongEtag: String,
        directBuf: ByteBuffer,
        initialTotalResumes: Int,
        onChunkWritten: suspend (Long) -> Unit,
    ) {
        var chunkOffset = initialStart
        var consecutiveStallAttempts = 0
        var totalResumes = initialTotalResumes

        while (chunkOffset <= chunkEnd) {
            currentCoroutineContext().ensureActive()
            val offsetBeforeAttempt = chunkOffset
            var retryDelayOverrideMs: Long? = null
            var lastRetryableStatus: Int? = null
            val request = Request.Builder()
                .url(url)
                .header("Accept-Encoding", "identity")
                .header("Range", "bytes=$chunkOffset-$chunkEnd")
                .header("If-Range", strongEtag)
                .get()
                .build()

            try {
                val call = parallelHttpClient.newCall(request)
                val retryAfterAttempt = withCallCancellation(call) {
                    call.awaitResponse().use { res ->
                        when (res.code) {
                            404, 410 -> throw DownloadExpiredException("Download expired on server.")
                            200, 416 -> throw ParallelValidatorChangedException()
                            429, 502, 503, 504 -> {
                                lastRetryableStatus = res.code
                                val retryAfterSeconds = SeraApiClient.parseRetryAfterSeconds(res.header("Retry-After"))
                                retryDelayOverrideMs = retryAfterSeconds?.times(1_000L)?.coerceIn(0L, MAX_RETRY_AFTER_MS)
                                true
                            }
                            206 -> {
                                val rangeInfo = parseContentRange(res.header("Content-Range"))
                                if (
                                    rangeInfo == null ||
                                    rangeInfo.start != chunkOffset ||
                                    (rangeInfo.total != null && rangeInfo.total != expectedTotal)
                                ) {
                                    throw ParallelValidatorChangedException()
                                }
                                val body = res.body ?: throw IOException("Empty response body.")
                                streamPositionalBody(
                                    body = body,
                                    sink = sink,
                                    startOffset = chunkOffset,
                                    chunkEnd = chunkEnd,
                                    directBuf = directBuf,
                                    onOffsetUpdated = { chunkOffset = it },
                                    onChunkWritten = onChunkWritten,
                                )
                                chunkOffset <= chunkEnd
                            }
                            else -> throw DownloadHttpException(
                                res.code,
                                "Download failed (HTTP ${res.code}).",
                            )
                        }
                    }
                }

                if (!retryAfterAttempt) {
                    return
                }

                val madeProgress = chunkOffset > offsetBeforeAttempt
                if (madeProgress) {
                    consecutiveStallAttempts = 0
                }
                if ((!madeProgress && consecutiveStallAttempts >= maxResumeAttempts) || totalResumes >= maxTotalResumes) {
                    val status = lastRetryableStatus
                    if (status != null) {
                        throw DownloadHttpException(status, "Download failed (HTTP $status).")
                    }
                    throw IOException("Parallel chunk interrupted before completion.")
                }
                if (!madeProgress) {
                    consecutiveStallAttempts += 1
                }
                totalResumes += 1
                sleeper(retryDelayOverrideMs ?: backoffMillis(consecutiveStallAttempts.coerceAtLeast(1)))
            } catch (e: CancellationException) {
                throw e
            } catch (e: DownloadExpiredException) {
                throw e
            } catch (e: DownloadHttpException) {
                throw e
            } catch (e: DiskWriteException) {
                throw e
            } catch (e: ParallelValidatorChangedException) {
                throw e
            } catch (e: SSLException) {
                throw e
            } catch (e: UnknownServiceException) {
                throw e
            } catch (e: IOException) {
                if (!currentCoroutineContext().isActive) {
                    throw CancellationException("Download cancelled", e)
                }
                val madeProgress = chunkOffset > offsetBeforeAttempt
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
                sleeper(backoffMillis(consecutiveStallAttempts.coerceAtLeast(1)))
            }
        }
    }

    private suspend fun streamPositionalBody(
        body: ResponseBody,
        sink: ResumableByteSink,
        startOffset: Long,
        chunkEnd: Long,
        directBuf: ByteBuffer,
        onOffsetUpdated: (Long) -> Unit,
        onChunkWritten: suspend (Long) -> Unit,
    ) {
        var currentOffset = startOffset
        var flushedFirst = false
        val source = body.source()
        try {
            var eof = false
            while (!eof && currentOffset <= chunkEnd) {
                currentCoroutineContext().ensureActive()
                val remainingInChunk = chunkEnd - currentOffset + 1L
                directBuf.clear()
                if (remainingInChunk < directBuf.capacity()) {
                    directBuf.limit(remainingInChunk.toInt())
                }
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
                    if (read == 0) {
                        break
                    }
                    if (!flushedFirst) {
                        break
                    }
                }
                val bufferedBytes = directBuf.position()
                if (bufferedBytes > 0 && (readError == null || currentCoroutineContext().isActive)) {
                    flushedFirst = true
                    directBuf.flip()
                    try {
                        sink.writeAt(currentOffset, directBuf)
                    } catch (e: IOException) {
                        throw DiskWriteException("Failed to write downloaded data to storage.", e)
                    }
                    currentOffset += bufferedBytes
                    onOffsetUpdated(currentOffset)
                    onChunkWritten(bufferedBytes.toLong())
                }
                if (readError != null) {
                    throw readError
                }
            }
        } finally {
            runCatching { source.close() }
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
                                val rangeTotal = parseTotalFromUnsatisfiableRange(res.header("Content-Range"))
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
                                val rangeInfo = parseContentRange(res.header("Content-Range"))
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
                                        ifRangeValidator = extractValidator(res)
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
                                ifRangeValidator = extractValidator(res)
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
                            else -> throw DownloadHttpException(
                                res.code,
                                "Download failed (HTTP ${res.code}).",
                            )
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
                sleeper(retryDelayOverrideMs ?: backoffMillis(consecutiveStallAttempts.coerceAtLeast(1)))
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
                sleeper(backoffMillis(consecutiveStallAttempts.coerceAtLeast(1)))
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
        val directBuf = ByteBuffer.allocateDirect(DIRECT_BUFFER_SIZE)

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
                    if (read == 0) {
                        break
                    }
                    if (!flushedFirst) {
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
        }
        bytesWritten
    }

    private data class ContentRangeInfo(
        val start: Long,
        val end: Long,
        val total: Long?,
    )

    private fun extractStrongEtag(response: Response): String? {
        return response.header("ETag")?.trim()?.takeIf {
            it.isNotEmpty() && !it.startsWith("W/", ignoreCase = true)
        }
    }

    private fun extractValidator(response: Response): String? {
        return extractStrongEtag(response)
            ?: response.header("Last-Modified")?.trim()?.takeIf { it.isNotEmpty() }
    }

    private fun parseContentRange(header: String?): ContentRangeInfo? {
        val raw = header?.trim() ?: return null
        val match = CONTENT_RANGE_PATTERN.matchEntire(raw) ?: return null
        val start = match.groupValues[1].toLongOrNull() ?: return null
        val end = match.groupValues[2].toLongOrNull() ?: return null
        val totalRaw = match.groupValues[3]
        val total = if (totalRaw == "*") null else (totalRaw.toLongOrNull() ?: return null)
        if (end < start) return null
        if (total != null && end >= total) return null
        return ContentRangeInfo(start, end, total)
    }

    private fun parseTotalFromUnsatisfiableRange(header: String?): Long? {
        val raw = header?.trim() ?: return null
        val match = UNSATISFIABLE_RANGE_PATTERN.matchEntire(raw) ?: return null
        return match.groupValues[1].toLongOrNull()
    }

    private fun backoffMillis(attempt: Int): Long {
        return (attempt * 1_000L).coerceAtMost(5_000L)
    }

    companion object {
        internal const val DIRECT_BUFFER_SIZE = 256 * 1024
        internal const val DEFAULT_PARALLEL_MIN_SIZE_BYTES = 8L * 1024L * 1024L
        internal const val DEFAULT_PARALLEL_FOUR_WAY_MIN_SIZE_BYTES = 24L * 1024L * 1024L
        private const val MAX_PARALLEL_CONNECTIONS = 8
        private const val PROGRESS_THROTTLE_MS = 200L
        private const val DEFAULT_MAX_RESUME_ATTEMPTS = 5
        private const val DEFAULT_MAX_TOTAL_RESUMES = 40
        private const val MAX_RETRY_AFTER_MS = 60_000L
        private val CONTENT_RANGE_PATTERN = Regex("^bytes\\s+(\\d+)-(\\d+)/(\\d+|\\*)$", RegexOption.IGNORE_CASE)
        private val UNSATISFIABLE_RANGE_PATTERN = Regex("^bytes\\s+\\*/(\\d+)$", RegexOption.IGNORE_CASE)
    }
}

internal suspend fun Call.awaitResponse(): Response {
    return suspendCancellableCoroutine { cont ->
        cont.invokeOnCancellation { cancel() }
        enqueue(
            object : Callback {
                override fun onFailure(call: Call, e: IOException) {
                    if (cont.isActive) {
                        cont.resumeWithException(e)
                    }
                }

                override fun onResponse(call: Call, response: Response) {
                    if (cont.isActive) {
                        cont.resume(response) { _, value, _ ->
                            value.close()
                        }
                    } else {
                        response.close()
                    }
                }
            },
        )
    }
}

internal suspend inline fun <T> withCallCancellation(
    call: Call,
    block: () -> T,
): T {
    val cancelHook = Job(currentCoroutineContext()[Job])
    val handle = cancelHook.invokeOnCompletion { cause ->
        if (cause != null) {
            call.cancel()
        }
    }
    return try {
        block()
    } finally {
        handle.dispose()
        cancelHook.complete()
    }
}
