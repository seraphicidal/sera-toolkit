package dev.sera.toolkit.data

import dev.sera.toolkit.domain.DeviceFileSaver
import dev.sera.toolkit.domain.DownloadPipeline
import dev.sera.toolkit.domain.SavedMediaFile
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.Call
import okhttp3.EventListener
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.InetAddress
import java.net.ServerSocket
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import kotlin.concurrent.thread

class Ac2CancellableHttpTest {

    @Test(timeout = 15_000)
    fun resumableDownloaderAbortsStalledStreamImmediatelyOnCancellation() = runBlocking {
        val releaseServer = CountDownLatch(1)
        val serverSocket = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))
        val serverThread = thread(isDaemon = true) {
            try {
                serverSocket.accept().use { socket ->
                    val reader = BufferedReader(InputStreamReader(socket.getInputStream()))
                    while (true) {
                        val line = reader.readLine() ?: break
                        if (line.isEmpty()) break
                    }
                    val out = socket.getOutputStream()
                    out.write(
                        ("HTTP/1.1 200 OK\r\n" +
                            "Content-Length: 65536\r\n" +
                            "Connection: close\r\n\r\n").toByteArray(Charsets.US_ASCII),
                    )
                    out.write(ByteArray(64) { 0x41 })
                    out.flush()
                    releaseServer.await(15, TimeUnit.SECONDS)
                }
            } catch (_: Exception) {
                Unit
            }
        }

        val httpClient = OkHttpClient.Builder()
            .connectTimeout(5, TimeUnit.SECONDS)
            .readTimeout(30, TimeUnit.SECONDS)
            .followRedirects(false)
            .build()
        val downloader = ResumableDownloader(
            httpClient = httpClient,
            sleeper = {},
            maxResumeAttempts = 1,
        )
        val firstChunkWritten = CompletableDeferred<Unit>()
        val sink = object : ResumableByteSink {
            override fun write(buffer: ByteArray, length: Int) {
                if (length > 0) {
                    firstChunkWritten.complete(Unit)
                }
            }
            override fun seek(offset: Long) {}
            override fun reset() {}
            override fun flush() {}
            override fun close() {}
        }

        val caught = AtomicReference<Throwable?>(null)
        val downloadJob = launch(Dispatchers.Default) {
            try {
                downloader.downloadToSink(
                    url = "http://127.0.0.1:${serverSocket.localPort}/api/jobs/0123456789abcdef/download",
                    sink = sink,
                    expectedSizeBytes = 65536L,
                )
            } catch (t: Throwable) {
                caught.set(t)
                throw t
            }
        }

        try {
            withTimeout(3_000L) { firstChunkWritten.await() }
            withTimeout(2_000L) { downloadJob.cancelAndJoin() }
            assertTrue(caught.get() is CancellationException)
        } finally {
            releaseServer.countDown()
            runCatching { serverSocket.close() }
            serverThread.join(2_000L)
            httpClient.dispatcher.executorService.shutdown()
            httpClient.connectionPool.evictAll()
        }
    }

    @Test(timeout = 15_000)
    fun seraApiClientExecuteJsonCancelsInFlightBlockingCallImmediately() = runBlocking {
        val requestAccepted = CompletableDeferred<Unit>()
        val releaseServer = CountDownLatch(1)
        val serverSocket = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))
        val serverThread = thread(isDaemon = true) {
            try {
                serverSocket.accept().use { socket ->
                    val reader = BufferedReader(InputStreamReader(socket.getInputStream()))
                    while (true) {
                        val line = reader.readLine() ?: break
                        if (line.isEmpty()) break
                    }
                    requestAccepted.complete(Unit)
                    releaseServer.await(15, TimeUnit.SECONDS)
                }
            } catch (_: Exception) {
                Unit
            }
        }

        val httpClient = OkHttpClient.Builder()
            .connectTimeout(5, TimeUnit.SECONDS)
            .readTimeout(30, TimeUnit.SECONDS)
            .build()
        val apiClient = SeraApiClient(
            httpClient = httpClient,
            sleeper = {},
        )

        val caught = AtomicReference<Throwable?>(null)
        val callJob = launch(Dispatchers.Default) {
            try {
                apiClient.fetchHealth("http://127.0.0.1:${serverSocket.localPort}")
            } catch (t: Throwable) {
                caught.set(t)
                throw t
            }
        }

        try {
            withTimeout(3_000L) { requestAccepted.await() }
            withTimeout(2_000L) { callJob.cancelAndJoin() }
            assertTrue(caught.get() is CancellationException)
        } finally {
            releaseServer.countDown()
            runCatching { serverSocket.close() }
            serverThread.join(2_000L)
            httpClient.dispatcher.executorService.shutdown()
            httpClient.connectionPool.evictAll()
        }
    }

    @Test(timeout = 15_000)
    fun gitHubUpdateCheckerCancelsInFlightRequestImmediately() = runBlocking {
        val requestAccepted = CompletableDeferred<Unit>()
        val releaseServer = CountDownLatch(1)
        val serverSocket = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))
        val serverThread = thread(isDaemon = true) {
            try {
                serverSocket.accept().use { socket ->
                    val reader = BufferedReader(InputStreamReader(socket.getInputStream()))
                    while (true) {
                        val line = reader.readLine() ?: break
                        if (line.isEmpty()) break
                    }
                    requestAccepted.complete(Unit)
                    releaseServer.await(15, TimeUnit.SECONDS)
                }
            } catch (_: Exception) {
                Unit
            }
        }

        val httpClient = OkHttpClient.Builder()
            .connectTimeout(5, TimeUnit.SECONDS)
            .readTimeout(30, TimeUnit.SECONDS)
            .build()
        val checker = GitHubUpdateChecker(
            httpClient = httpClient,
            releasesUrl = "http://127.0.0.1:${serverSocket.localPort}/releases",
        )

        val caught = AtomicReference<Throwable?>(null)
        val checkJob = launch(Dispatchers.Default) {
            try {
                checker.checkForUpdates("2.0.0", 1)
            } catch (t: Throwable) {
                caught.set(t)
                throw t
            }
        }

        try {
            withTimeout(3_000L) { requestAccepted.await() }
            withTimeout(2_000L) { checkJob.cancelAndJoin() }
            assertTrue(caught.get() is CancellationException)
        } finally {
            releaseServer.countDown()
            runCatching { serverSocket.close() }
            serverThread.join(2_000L)
            httpClient.dispatcher.executorService.shutdown()
            httpClient.connectionPool.evictAll()
        }
    }

    @Test(timeout = 15_000)
    fun downloadPipelineCancelsNewlyCreatedRemoteJobIfCancelledAsCreateJobCompletes() = runBlocking {
        val server = MockWebServer()
        val recordedRequests = CopyOnWriteArrayList<String>()
        val deleteReceived = CompletableDeferred<Unit>()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val entry = "${request.method} ${request.path}"
                recordedRequests.add(entry)
                return when {
                    request.method == "POST" && request.path == "/api/jobs" -> MockResponse()
                        .setResponseCode(202)
                        .setBody("""{"id":"abcdef0123456789","state":"queued","step":"Queued","progress":{"percent":0},"provider":"youtube","createdAt":"2026-11-28T00:00:00Z","updatedAt":"2026-11-28T00:00:00Z"}""")
                    request.method == "DELETE" && request.path == "/api/jobs/abcdef0123456789" -> {
                        deleteReceived.complete(Unit)
                        MockResponse().setResponseCode(200).setBody("{}")
                    }
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }
        server.start()
        val baseUrl = server.url("").toString().trimEnd('/')

        val pipelineJobRef = AtomicReference<Job?>(null)
        val httpClient = OkHttpClient.Builder()
            .connectTimeout(5, TimeUnit.SECONDS)
            .readTimeout(10, TimeUnit.SECONDS)
            .eventListener(
                object : EventListener() {
                    override fun responseBodyEnd(call: Call, byteCount: Long) {
                        if (call.request().method == "POST" && call.request().url.encodedPath == "/api/jobs") {
                            pipelineJobRef.get()?.cancel()
                        }
                    }
                },
            )
            .build()

        val apiClient = SeraApiClient(
            httpClient = httpClient,
            sleeper = {},
            streamGraceMs = 200L,
            pollIntervalMs = 10L,
        )
        val fileSaved = AtomicBoolean(false)
        val pipeline = DownloadPipeline(
            apiClient = apiClient,
            fileSaver = DeviceFileSaver { _, _, filename, mimeType, _, _ ->
                fileSaved.set(true)
                SavedMediaFile("content://downloads/1", filename, mimeType, 128L)
            },
        )
        val task = DownloadTaskRecord(
            id = "task-create-cancel",
            sourceUrl = "https://youtu.be/dQw4w9WgXcQ",
            serverUrl = baseUrl,
            title = "Cancel After Create",
            infoId = "info-1",
            optionIds = listOf("opt-1"),
        )

        val caught = AtomicReference<Throwable?>(null)
        val job = launch(Dispatchers.Default) {
            try {
                pipeline.execute(task)
            } catch (t: Throwable) {
                caught.set(t)
                throw t
            }
        }
        pipelineJobRef.set(job)

        try {
            withTimeout(3_000L) {
                job.join()
                deleteReceived.await()
            }
            assertTrue(caught.get() is CancellationException)
            assertFalse(fileSaved.get())
            assertTrue(recordedRequests.contains("DELETE /api/jobs/abcdef0123456789"))
            assertFalse(recordedRequests.any { it.contains("/events") })
        } finally {
            server.shutdown()
            httpClient.dispatcher.executorService.shutdown()
            httpClient.connectionPool.evictAll()
        }
    }
}
