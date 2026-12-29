package dev.sera.toolkit.data

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.isActive
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import okhttp3.Call
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody
import java.io.IOException
import java.net.UnknownServiceException
import java.nio.ByteBuffer
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import javax.net.ssl.SSLException
import kotlin.math.roundToInt

internal sealed interface StreamZeroOutcome {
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

internal class ParallelRangeDownloader(
    private val parallelHttpClient: OkHttpClient,
    private val ioDispatcher: CoroutineDispatcher,
    private val sleeper: suspend (Long) -> Unit,
    private val maxResumeAttempts: Int,
    private val maxTotalResumes: Int,
    private val nowMillis: () -> Long,
    private val parallelMinSizeBytes: Long,
    private val streamBody: suspend (
        body: ResponseBody,
        sink: ResumableByteSink,
        startOffset: Long,
        seekBeforeWrite: Boolean,
        totalBytes: Long,
        onBytesWritten: (Long) -> Unit,
        onProgress: suspend (TransferProgress) -> Unit,
    ) -> Long,
    private val flushSink: suspend (ResumableByteSink) -> Unit,
) {
    private class ParallelValidatorChangedException : IOException("Remote file changed during parallel download.")

    private data class ByteRangeChunk(
        val start: Long,
        val end: Long,
    )

    suspend fun attemptParallel(
        url: String,
        sink: ResumableByteSink,
        expectedSizeBytes: Long,
        connections: Int,
        onProgress: suspend (TransferProgress) -> Unit,
    ): StreamZeroOutcome {
        val initialChunkSize = (expectedSizeBytes / connections).coerceAtLeast(1L)
        val requestedChunk0End = (initialChunkSize - 1L).coerceAtMost(expectedSizeBytes - 1L)
        val request0 = Request.Builder()
            .url(url)
            .header("Accept-Encoding", "identity")
            .header("Range", "bytes=0-$requestedChunk0End")
            .get()
            .build()

        return try {
            val call0 = parallelHttpClient.newCall(request0)
            withCallCancellation(call0) {
                val res0 = call0.awaitResponse()
                try {
                    when (res0.code) {
                        404, 410 -> throw DownloadExpiredException("Download expired on server.")
                        429, 502, 503, 504 -> {
                            val retryAfterSeconds = SeraApiClient.parseRetryAfterSeconds(res0.header("Retry-After"))
                            val delayMs = retryAfterSeconds?.times(1_000L)
                                ?.coerceIn(0L, ResumableDownloader.MAX_RETRY_AFTER_MS)
                                ?: TransferHeaderParser.backoffMillis(1)
                            StreamZeroOutcome.ContinueSingle(
                                bytesWritten = 0L,
                                knownTotalBytes = expectedSizeBytes,
                                ifRangeValidator = null,
                                delayBeforeNextMs = delayMs,
                                initialTotalResumes = 1,
                                initialStallAttempts = 1,
                            )
                        }
                        200 -> handleStreamZeroFallback200(res = res0, sink = sink, onProgress = onProgress)
                        206 -> handleStreamZero206(
                            url = url,
                            call0 = call0,
                            res0 = res0,
                            sink = sink,
                            expectedSizeBytes = expectedSizeBytes,
                            connections = connections,
                            onProgress = onProgress,
                        )
                        else -> throw DownloadHttpException(res0.code, "Download failed (HTTP ${res0.code}).")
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
                delayBeforeNextMs = TransferHeaderParser.backoffMillis(1),
                initialTotalResumes = 1,
                initialStallAttempts = 1,
                needsReset = true,
            )
        }
    }

    private suspend fun handleStreamZeroFallback200(
        res: Response,
        sink: ResumableByteSink,
        onProgress: suspend (TransferProgress) -> Unit,
    ): StreamZeroOutcome {
        val validator = TransferHeaderParser.extractValidator(res)
        val body = res.body ?: throw IOException("Empty response body.")
        val contentLength = body.contentLength()
        val knownTotal = if (contentLength > 0L) contentLength else -1L
        var bytesWritten = 0L
        try {
            streamBody(body, sink, 0L, false, knownTotal, { bytesWritten = it }, onProgress)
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
                delayBeforeNextMs = TransferHeaderParser.backoffMillis(1),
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
            delayBeforeNextMs = TransferHeaderParser.backoffMillis(1),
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
        val rangeInfo = TransferHeaderParser.parseContentRange(res0.header("Content-Range"))
        val strongEtag = TransferHeaderParser.extractStrongEtag(res0)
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
            return fallbackSingleFrom206(rangeInfo, res0, sink, onProgress)
        }

        val chunk0End = rangeInfo.end
        val remainingStart = chunk0End + 1L
        val remainingBytes = actualTotal - remainingStart
        val extraWorkers = minOf((connections - 1).toLong(), remainingBytes).toInt().coerceAtLeast(1)
        val workSliceBytes = minOf(
            ResumableDownloader.WORK_STEALING_CHUNK_BYTES,
            maxOf(1L, (remainingBytes + extraWorkers - 1L) / extraWorkers),
        )
        val nextRangeCursor = AtomicLong(remainingStart)

        fun claimNextRange(): ByteRangeChunk? {
            while (true) {
                val start = nextRangeCursor.get()
                if (start >= actualTotal) return null
                val end = minOf(actualTotal - 1L, start + workSliceBytes - 1L)
                if (nextRangeCursor.compareAndSet(start, end + 1L)) {
                    return ByteRangeChunk(start = start, end = end)
                }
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
                (now - prevNotify >= ResumableDownloader.PROGRESS_THROTTLE_MS && lastNotifyAtMs.compareAndSet(prevNotify, now))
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
                val directBuf = DirectBufferPool.acquire(ResumableDownloader.DIRECT_BUFFER_SIZE)
                try {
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
                            sleeper(TransferHeaderParser.backoffMillis(1))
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
                    while (true) {
                        val nextChunk = claimNextRange() ?: break
                        downloadChunkRange(
                            url = url,
                            sink = sink,
                            initialStart = nextChunk.start,
                            chunkEnd = nextChunk.end,
                            expectedTotal = actualTotal,
                            strongEtag = strongEtag,
                            directBuf = directBuf,
                            initialTotalResumes = 0,
                            onChunkWritten = { delta -> reportParallelProgress(delta) },
                        )
                    }
                } finally {
                    DirectBufferPool.release(directBuf)
                }
            }

            val siblingWorkers = List(extraWorkers) {
                async(ioDispatcher) {
                    val directBuf = DirectBufferPool.acquire(ResumableDownloader.DIRECT_BUFFER_SIZE)
                    try {
                        while (true) {
                            val chunk = claimNextRange() ?: break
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
                    } finally {
                        DirectBufferPool.release(directBuf)
                    }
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

    private suspend fun fallbackSingleFrom206(
        rangeInfo: ContentRangeInfo?,
        res0: Response,
        sink: ResumableByteSink,
        onProgress: suspend (TransferProgress) -> Unit,
    ): StreamZeroOutcome {
        if (rangeInfo == null || rangeInfo.start != 0L) {
            return StreamZeroOutcome.ContinueSingle(
                bytesWritten = 0L,
                knownTotalBytes = -1L,
                ifRangeValidator = null,
                needsReset = true,
            )
        }
        val validator = TransferHeaderParser.extractValidator(res0)
        val body = res0.body ?: throw IOException("Empty response body.")
        val knownTotal = rangeInfo.total?.takeIf { it > 0L } ?: -1L
        var bytesWritten = 0L
        try {
            streamBody(body, sink, 0L, false, knownTotal, { bytesWritten = it }, onProgress)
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
                delayBeforeNextMs = TransferHeaderParser.backoffMillis(1),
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
                                retryDelayOverrideMs = retryAfterSeconds?.times(1_000L)
                                    ?.coerceIn(0L, ResumableDownloader.MAX_RETRY_AFTER_MS)
                                true
                            }
                            206 -> {
                                val rangeInfo = TransferHeaderParser.parseContentRange(res.header("Content-Range"))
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
                            else -> throw DownloadHttpException(res.code, "Download failed (HTTP ${res.code}).")
                        }
                    }
                }

                if (!retryAfterAttempt) return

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
                sleeper(retryDelayOverrideMs ?: TransferHeaderParser.backoffMillis(consecutiveStallAttempts.coerceAtLeast(1)))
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
                sleeper(TransferHeaderParser.backoffMillis(consecutiveStallAttempts.coerceAtLeast(1)))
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
                    if (read == 0 || !flushedFirst) {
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
}
