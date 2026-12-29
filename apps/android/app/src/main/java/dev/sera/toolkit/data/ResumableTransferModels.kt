package dev.sera.toolkit.data

import okhttp3.Response
import java.io.IOException
import java.nio.ByteBuffer
import java.nio.channels.FileChannel
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.atomic.AtomicInteger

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
    }

    override fun close() {
        channel.close()
    }
}

internal object DirectBufferPool {
    private const val MAX_POOLED = 8
    private val pool = ConcurrentLinkedQueue<ByteBuffer>()
    private val pooledCount = AtomicInteger(0)

    fun acquire(size: Int): ByteBuffer {
        val existing = pool.poll()
        if (existing != null && existing.capacity() == size) {
            pooledCount.decrementAndGet()
            existing.clear()
            return existing
        }
        return ByteBuffer.allocateDirect(size)
    }

    fun release(buffer: ByteBuffer) {
        if (buffer.capacity() != ResumableDownloader.DIRECT_BUFFER_SIZE) return
        if (pooledCount.incrementAndGet() <= MAX_POOLED) {
            buffer.clear()
            pool.offer(buffer)
        } else {
            pooledCount.decrementAndGet()
        }
    }
}

internal data class ContentRangeInfo(
    val start: Long,
    val end: Long,
    val total: Long?,
)

internal object TransferHeaderParser {
    private val CONTENT_RANGE_PATTERN = Regex("^bytes\\s+(\\d+)-(\\d+)/(\\d+|\\*)$", RegexOption.IGNORE_CASE)
    private val UNSATISFIABLE_RANGE_PATTERN = Regex("^bytes\\s+\\*/(\\d+)$", RegexOption.IGNORE_CASE)

    fun extractStrongEtag(response: Response): String? {
        return response.header("ETag")?.trim()?.takeIf {
            it.isNotEmpty() && !it.startsWith("W/", ignoreCase = true)
        }
    }

    fun extractValidator(response: Response): String? {
        return extractStrongEtag(response)
            ?: response.header("Last-Modified")?.trim()?.takeIf { it.isNotEmpty() }
    }

    fun parseContentRange(header: String?): ContentRangeInfo? {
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

    fun parseTotalFromUnsatisfiableRange(header: String?): Long? {
        val raw = header?.trim() ?: return null
        val match = UNSATISFIABLE_RANGE_PATTERN.matchEntire(raw) ?: return null
        return match.groupValues[1].toLongOrNull()
    }

    fun backoffMillis(attempt: Int): Long {
        return (attempt * 1_000L).coerceAtMost(5_000L)
    }
}
