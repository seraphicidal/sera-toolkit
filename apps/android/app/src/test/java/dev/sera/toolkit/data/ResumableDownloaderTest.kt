package dev.sera.toolkit.data

import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Runnable
import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import okio.Buffer
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.io.IOException
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.util.concurrent.atomic.AtomicInteger
import javax.net.ssl.SSLHandshakeException
import kotlin.coroutines.CoroutineContext

class ResumableDownloaderTest {
    private lateinit var server: MockWebServer
    private lateinit var downloader: ResumableDownloader
    private lateinit var tempFile: File

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
        downloader = ResumableDownloader(
            httpClient = OkHttpClient.Builder().followRedirects(false).build(),
            sleeper = {},
            maxResumeAttempts = 3,
        )
        tempFile = File.createTempFile("sera-resume-test-", ".bin")
    }

    @After
    fun tearDown() {
        server.shutdown()
        tempFile.delete()
    }

    @Test(timeout = 15_000)
    fun resumesDroppedTransferWithRangeAndIfRange() = runBlocking {
        val fullPayload = ByteArray(1024) { idx -> (idx % 251).toByte() }
        val firstPart = fullPayload.copyOfRange(0, 400)
        val secondPart = fullPayload.copyOfRange(400, 1024)
        val etag = "\"400-abcdef\""

        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .addHeader("ETag", etag)
                .addHeader("Accept-Ranges", "bytes")
                .setBody(Buffer().write(firstPart))
                .setHeader("Content-Length", fullPayload.size),
        )
        server.enqueue(
            MockResponse()
                .setResponseCode(206)
                .addHeader("ETag", etag)
                .addHeader("Content-Range", "bytes 400-1023/1024")
                .setBody(Buffer().write(secondPart)),
        )

        val written = RandomAccessFile(tempFile, "rw").use { raf ->
            downloader.downloadToSink(
                url = server.url("/api/jobs/0123456789abcdef/download").toString(),
                sink = FileChannelSink(raf.channel),
                expectedSizeBytes = fullPayload.size.toLong(),
            )
        }

        assertEquals(fullPayload.size.toLong(), written)
        assertArrayEquals(fullPayload, tempFile.readBytes())

        val req1 = server.takeRequest()
        assertEquals(null, req1.getHeader("Range"))
        val req2 = server.takeRequest()
        assertEquals("bytes=400-", req2.getHeader("Range"))
        assertEquals(etag, req2.getHeader("If-Range"))
    }

    @Test(timeout = 15_000)
    fun restartsFromZeroWhenIfRangeMismatchReturns200() = runBlocking {
        val oldFirstPart = ByteArray(300) { 0x11 }
        val newPayload = ByteArray(600) { idx -> (idx % 199).toByte() }

        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .addHeader("ETag", "\"old-etag\"")
                .setBody(Buffer().write(oldFirstPart))
                .setHeader("Content-Length", 900),
        )
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .addHeader("ETag", "\"new-etag\"")
                .setBody(Buffer().write(newPayload)),
        )

        val written = RandomAccessFile(tempFile, "rw").use { raf ->
            downloader.downloadToSink(
                url = server.url("/api/jobs/0123456789abcdef/download").toString(),
                sink = FileChannelSink(raf.channel),
            )
        }

        assertEquals(newPayload.size.toLong(), written)
        assertArrayEquals(newPayload, tempFile.readBytes())
        server.takeRequest()
        val req2 = server.takeRequest()
        assertEquals("bytes=300-", req2.getHeader("Range"))
        assertEquals("\"old-etag\"", req2.getHeader("If-Range"))
    }

    @Test(timeout = 15_000)
    fun throwsDownloadExpiredExceptionOn404() = runBlocking {
        server.enqueue(MockResponse().setResponseCode(404))

        var caught: Throwable? = null
        try {
            RandomAccessFile(tempFile, "rw").use { raf ->
                downloader.downloadToSink(
                    url = server.url("/api/jobs/0123456789abcdef/download").toString(),
                    sink = FileChannelSink(raf.channel),
                )
            }
        } catch (t: Throwable) {
            caught = t
        }
        assertEquals(DownloadExpiredException::class.java, caught?.javaClass)
    }

    @Test(timeout = 15_000)
    fun streamsMultiChunkPayloadWithoutPerChunkDispatcherSwitches() = runBlocking {
        val dispatches = AtomicInteger(0)
        val countingDispatcher = object : CoroutineDispatcher() {
            override fun dispatch(context: CoroutineContext, block: Runnable) {
                dispatches.incrementAndGet()
                block.run()
            }
        }
        val countedDownloader = ResumableDownloader(
            httpClient = OkHttpClient.Builder().followRedirects(false).build(),
            ioDispatcher = countingDispatcher,
            sleeper = {},
            maxResumeAttempts = 1,
        )
        val payload = ByteArray(512 * 1024) { idx -> (idx % 251).toByte() }
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .setBody(Buffer().write(payload))
                .setHeader("Content-Length", payload.size),
        )

        val written = RandomAccessFile(tempFile, "rw").use { raf ->
            countedDownloader.downloadToSink(
                url = server.url("/api/jobs/0123456789abcdef/download").toString(),
                sink = FileChannelSink(raf.channel),
                expectedSizeBytes = payload.size.toLong(),
            )
        }

        assertEquals(payload.size.toLong(), written)
        assertArrayEquals(payload, tempFile.readBytes())
        assertTrue("Expected <= 2 IO dispatches, got ${dispatches.get()}", dispatches.get() <= 2)
    }

    @Test(timeout = 15_000)
    fun http416WithOversizedLocalDataResetsInsteadOfCompleting() = runBlocking {
        val stalePrefix = ByteArray(600) { 0x55 }
        val freshPayload = ByteArray(500) { idx -> (idx % 197).toByte() }

        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .addHeader("ETag", "\"v1\"")
                .setBody(Buffer().write(stalePrefix))
                .setHeader("Content-Length", 1000)
                .setSocketPolicy(SocketPolicy.DISCONNECT_AT_END),
        )
        server.enqueue(
            MockResponse()
                .setResponseCode(416)
                .addHeader("Content-Range", "bytes */500"),
        )
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .addHeader("ETag", "\"v2\"")
                .setBody(Buffer().write(freshPayload))
                .setHeader("Content-Length", freshPayload.size),
        )

        val written = RandomAccessFile(tempFile, "rw").use { raf ->
            downloader.downloadToSink(
                url = server.url("/api/jobs/0123456789abcdef/download").toString(),
                sink = FileChannelSink(raf.channel),
                expectedSizeBytes = 1000L,
            )
        }

        assertEquals(freshPayload.size.toLong(), written)
        assertArrayEquals(freshPayload, tempFile.readBytes())

        val req1 = server.takeRequest()
        assertNull(req1.getHeader("Range"))
        val req2 = server.takeRequest()
        assertEquals("bytes=600-", req2.getHeader("Range"))
        assertEquals("\"v1\"", req2.getHeader("If-Range"))
        val req3 = server.takeRequest()
        assertNull(req3.getHeader("Range"))
        assertNull(req3.getHeader("If-Range"))
    }

    @Test(timeout = 15_000)
    fun http416WithExactRangeTotalCompletesWithoutReset() = runBlocking {
        val exactPayload = ByteArray(500) { idx -> (idx % 191).toByte() }

        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .setBody(Buffer().write(exactPayload))
                .setHeader("Content-Length", 800)
                .setSocketPolicy(SocketPolicy.DISCONNECT_AT_END),
        )
        server.enqueue(
            MockResponse()
                .setResponseCode(416)
                .addHeader("Content-Range", "bytes */500"),
        )

        val written = RandomAccessFile(tempFile, "rw").use { raf ->
            downloader.downloadToSink(
                url = server.url("/api/jobs/0123456789abcdef/download").toString(),
                sink = FileChannelSink(raf.channel),
                expectedSizeBytes = 800L,
            )
        }

        assertEquals(exactPayload.size.toLong(), written)
        assertArrayEquals(exactPayload, tempFile.readBytes())
        assertEquals(2, server.requestCount)
    }

    @Test(timeout = 15_000)
    fun partialWriteResumeSeeksAndTruncatesTrailingBytesBeforeAppending() = runBlocking {
        val fullPayload = ByteArray(1000) { idx -> (idx % 239).toByte() }
        val firstPart = fullPayload.copyOfRange(0, 400)
        val secondPart = fullPayload.copyOfRange(400, 1000)
        val seekOffsets = mutableListOf<Long>()

        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .setBody(Buffer().write(firstPart))
                .setHeader("Content-Length", fullPayload.size)
                .setSocketPolicy(SocketPolicy.DISCONNECT_AT_END),
        )
        server.enqueue(
            MockResponse()
                .setResponseCode(206)
                .addHeader("Content-Range", "bytes 400-999/1000")
                .setBody(Buffer().write(secondPart)),
        )

        val written = RandomAccessFile(tempFile, "rw").use { raf ->
            val channel = raf.channel
            val delegate = FileChannelSink(channel)
            var totalWrittenThroughSink = 0L
            var injectedTrailingNoise = false
            val recordingSink = object : ResumableByteSink {
                override fun write(buffer: ByteArray, length: Int) {
                    delegate.write(buffer, length)
                    totalWrittenThroughSink += length
                    if (!injectedTrailingNoise && totalWrittenThroughSink == 400L) {
                        injectedTrailingNoise = true
                        val noise = ByteBuffer.wrap(ByteArray(128) { 0x7F })
                        while (noise.hasRemaining()) {
                            channel.write(noise)
                        }
                    }
                }

                override fun seek(offset: Long) {
                    seekOffsets.add(offset)
                    delegate.seek(offset)
                }

                override fun reset() = delegate.reset()

                override fun flush() = delegate.flush()

                override fun close() = delegate.close()
            }

            downloader.downloadToSink(
                url = server.url("/api/jobs/0123456789abcdef/download").toString(),
                sink = recordingSink,
                expectedSizeBytes = fullPayload.size.toLong(),
            )
        }

        assertEquals(listOf(400L), seekOffsets)
        assertEquals(fullPayload.size.toLong(), written)
        assertArrayEquals(fullPayload, tempFile.readBytes())
    }

    @Test(timeout = 15_000)
    fun sslHandshakeExceptionIsNotRetried() = runBlocking {
        val attempts = AtomicInteger(0)
        val sleepCalls = AtomicInteger(0)
        val sslClient = OkHttpClient.Builder()
            .addInterceptor {
                attempts.incrementAndGet()
                throw SSLHandshakeException("Certificate verification failed")
            }
            .build()
        val sslDownloader = ResumableDownloader(
            httpClient = sslClient,
            sleeper = { sleepCalls.incrementAndGet() },
            maxResumeAttempts = 3,
        )

        var caught: Throwable? = null
        try {
            RandomAccessFile(tempFile, "rw").use { raf ->
                sslDownloader.downloadToSink(
                    url = server.url("/api/jobs/0123456789abcdef/download").toString(),
                    sink = FileChannelSink(raf.channel),
                )
            }
        } catch (t: Throwable) {
            caught = t
        }

        assertEquals(SSLHandshakeException::class.java, caught?.javaClass)
        assertEquals(1, attempts.get())
        assertEquals(0, sleepCalls.get())
    }

    @Test(timeout = 15_000)
    fun diskWriteErrorThrowsDiskWriteExceptionWithoutRetrying() = runBlocking {
        val payload = ByteArray(1024) { 0x2A }
        server.enqueue(MockResponse().setResponseCode(200).setBody(Buffer().write(payload)))
        server.enqueue(MockResponse().setResponseCode(200).setBody(Buffer().write(payload)))

        val sleepCalls = AtomicInteger(0)
        val trackedDownloader = ResumableDownloader(
            httpClient = OkHttpClient.Builder().followRedirects(false).build(),
            sleeper = { sleepCalls.incrementAndGet() },
            maxResumeAttempts = 3,
        )
        val failingSink = object : ResumableByteSink {
            override fun write(buffer: ByteArray, length: Int) {
                throw IOException("No space left on device")
            }

            override fun seek(offset: Long) = Unit

            override fun reset() = Unit

            override fun flush() = Unit

            override fun close() = Unit
        }

        var caught: Throwable? = null
        try {
            trackedDownloader.downloadToSink(
                url = server.url("/api/jobs/0123456789abcdef/download").toString(),
                sink = failingSink,
            )
        } catch (t: Throwable) {
            caught = t
        }

        assertEquals(DiskWriteException::class.java, caught?.javaClass)
        assertEquals(1, server.requestCount)
        assertEquals(0, sleepCalls.get())
    }

    @Test(timeout = 15_000)
    fun retries429And503WithRetryAfterWhilePreservingRangeAndIfRange() = runBlocking {
        val fullPayload = ByteArray(1000) { idx -> (idx % 211).toByte() }
        val firstPart = fullPayload.copyOfRange(0, 400)
        val secondPart = fullPayload.copyOfRange(400, 1000)
        val strongEtag = "\"strong-etag-42\""
        val sleptMs = mutableListOf<Long>()

        val trackedDownloader = ResumableDownloader(
            httpClient = OkHttpClient.Builder().followRedirects(false).build(),
            sleeper = { ms -> sleptMs.add(ms) },
            maxResumeAttempts = 4,
        )

        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .addHeader("ETag", strongEtag)
                .setBody(Buffer().write(firstPart))
                .setHeader("Content-Length", fullPayload.size)
                .setSocketPolicy(SocketPolicy.DISCONNECT_AT_END),
        )
        server.enqueue(
            MockResponse()
                .setResponseCode(429)
                .addHeader("Retry-After", "4"),
        )
        server.enqueue(
            MockResponse()
                .setResponseCode(503)
                .addHeader("Retry-After", "2"),
        )
        server.enqueue(
            MockResponse()
                .setResponseCode(206)
                .addHeader("ETag", strongEtag)
                .addHeader("Content-Range", "bytes 400-999/1000")
                .setBody(Buffer().write(secondPart)),
        )

        val written = RandomAccessFile(tempFile, "rw").use { raf ->
            trackedDownloader.downloadToSink(
                url = server.url("/api/jobs/0123456789abcdef/download").toString(),
                sink = FileChannelSink(raf.channel),
                expectedSizeBytes = fullPayload.size.toLong(),
            )
        }

        assertEquals(fullPayload.size.toLong(), written)
        assertArrayEquals(fullPayload, tempFile.readBytes())
        assertEquals(listOf(1_000L, 4_000L, 2_000L), sleptMs)

        server.takeRequest()
        repeat(3) {
            val retryReq = server.takeRequest()
            assertEquals("bytes=400-", retryReq.getHeader("Range"))
            assertEquals(strongEtag, retryReq.getHeader("If-Range"))
        }
    }

    @Test(timeout = 15_000)
    fun weakEtagIsSkippedInIfRangeWithoutLastModified() = runBlocking {
        val fullPayload = ByteArray(1000) { idx -> (idx % 181).toByte() }
        val firstPart = fullPayload.copyOfRange(0, 400)
        val secondPart = fullPayload.copyOfRange(400, 1000)

        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .addHeader("ETag", "W/\"weak-etag-1\"")
                .setBody(Buffer().write(firstPart))
                .setHeader("Content-Length", fullPayload.size)
                .setSocketPolicy(SocketPolicy.DISCONNECT_AT_END),
        )
        server.enqueue(
            MockResponse()
                .setResponseCode(206)
                .addHeader("Content-Range", "bytes 400-999/1000")
                .setBody(Buffer().write(secondPart)),
        )

        RandomAccessFile(tempFile, "rw").use { raf ->
            downloader.downloadToSink(
                url = server.url("/api/jobs/0123456789abcdef/download").toString(),
                sink = FileChannelSink(raf.channel),
                expectedSizeBytes = fullPayload.size.toLong(),
            )
        }
        server.takeRequest()
        val reqWithoutLastModified = server.takeRequest()
        assertEquals("bytes=400-", reqWithoutLastModified.getHeader("Range"))
        assertNull(reqWithoutLastModified.getHeader("If-Range"))
    }

    @Test(timeout = 15_000)
    fun weakEtagIsSkippedInIfRangeAndFallsBackToLastModified() = runBlocking {
        val fullPayload = ByteArray(1000) { idx -> (idx % 181).toByte() }
        val firstPart = fullPayload.copyOfRange(0, 400)
        val secondPart = fullPayload.copyOfRange(400, 1000)
        val lastModified = "Wed, 21 Oct 2015 07:28:00 GMT"

        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .addHeader("ETag", "w/\"weak-etag-2\"")
                .addHeader("Last-Modified", lastModified)
                .setBody(Buffer().write(firstPart))
                .setHeader("Content-Length", fullPayload.size)
                .setSocketPolicy(SocketPolicy.DISCONNECT_AT_END),
        )
        server.enqueue(
            MockResponse()
                .setResponseCode(206)
                .addHeader("Content-Range", "bytes 400-999/1000")
                .setBody(Buffer().write(secondPart)),
        )

        RandomAccessFile(tempFile, "rw").use { raf ->
            downloader.downloadToSink(
                url = server.url("/api/jobs/0123456789abcdef/download").toString(),
                sink = FileChannelSink(raf.channel),
                expectedSizeBytes = fullPayload.size.toLong(),
            )
        }
        server.takeRequest()
        val reqWithLastModified = server.takeRequest()
        assertEquals("bytes=400-", reqWithLastModified.getHeader("Range"))
        assertEquals(lastModified, reqWithLastModified.getHeader("If-Range"))
    }
}
