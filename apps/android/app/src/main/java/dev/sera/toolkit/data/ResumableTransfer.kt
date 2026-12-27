package dev.sera.toolkit.data

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.isActive
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import okhttp3.Call
import okhttp3.Callback
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import java.io.IOException
import java.net.UnknownServiceException
import java.nio.ByteBuffer
import java.nio.channels.FileChannel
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
    fun seek(offset: Long)
    fun reset()
    fun flush()
}

class FileChannelSink(private val channel: FileChannel) : ResumableByteSink {
    override fun write(buffer: ByteArray, length: Int) {
        val byteBuffer = ByteBuffer.wrap(buffer, 0, length)
        while (byteBuffer.hasRemaining()) {
            channel.write(byteBuffer)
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

class ResumableDownloader(
    private val httpClient: OkHttpClient,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val sleeper: suspend (Long) -> Unit = { delay(it) },
    private val maxResumeAttempts: Int = DEFAULT_MAX_RESUME_ATTEMPTS,
    private val maxTotalResumes: Int = DEFAULT_MAX_TOTAL_RESUMES,
    private val nowMillis: () -> Long = { System.nanoTime() / 1_000_000L },
) {
    suspend fun downloadToSink(
        url: String,
        sink: ResumableByteSink,
        expectedSizeBytes: Long? = null,
        onProgress: suspend (TransferProgress) -> Unit = {},
    ): Long {
        var bytesWritten = 0L
        var knownTotalBytes = expectedSizeBytes?.takeIf { it > 0L } ?: -1L
        var ifRangeValidator: String? = null
        var consecutiveStallAttempts = 0
        var totalResumes = 0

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
                    withContext(ioDispatcher) {
                        try {
                            sink.flush()
                        } catch (e: IOException) {
                            throw DiskWriteException("Failed to flush downloaded file to storage.", e)
                        }
                    }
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

    private suspend fun streamBody(
        body: okhttp3.ResponseBody,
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
        var sessionBytes = 0L

        val input = body.byteStream()
        try {
            val buffer = ByteArray(BUFFER_SIZE)
            while (true) {
                currentCoroutineContext().ensureActive()
                val read = input.read(buffer)
                if (read == -1) break
                try {
                    sink.write(buffer, read)
                } catch (e: IOException) {
                    throw DiskWriteException("Failed to write downloaded data to storage.", e)
                }
                bytesWritten += read
                onBytesWritten(bytesWritten)
                sessionBytes += read

                val now = nowMillis()
                if (!hasNotified || now - lastNotifyAt >= PROGRESS_THROTTLE_MS || (totalBytes > 0L && bytesWritten >= totalBytes)) {
                    hasNotified = true
                    lastNotifyAt = now
                    val elapsedSec = ((now - sessionStartAt).coerceAtLeast(1L)) / 1000.0
                    val speed = if (elapsedSec >= 0.25 && sessionBytes > 0L) {
                        sessionBytes.toDouble() / elapsedSec
                    } else {
                        null
                    }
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
        } finally {
            runCatching { input.close() }
        }
        bytesWritten
    }

    private data class ContentRangeInfo(
        val start: Long,
        val end: Long,
        val total: Long?,
    )

    private fun extractValidator(response: Response): String? {
        val strongEtag = response.header("ETag")?.trim()?.takeIf {
            it.isNotEmpty() && !it.startsWith("W/", ignoreCase = true)
        }
        return strongEtag ?: response.header("Last-Modified")?.trim()?.takeIf { it.isNotEmpty() }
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
        private const val BUFFER_SIZE = 64 * 1024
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
