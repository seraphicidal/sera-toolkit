package dev.sera.toolkit.data

import dev.sera.toolkit.model.ErrorCodes
import dev.sera.toolkit.model.JobState
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okhttp3.mockwebserver.SocketPolicy
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

class Ac4ObserveJobTest {
    private lateinit var server: MockWebServer
    private lateinit var baseUrl: String

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
        baseUrl = server.url("").toString().trimEnd('/')
    }

    @After
    fun tearDown() {
        server.shutdown()
    }

    @Test(timeout = 10_000)
    fun observeJobEmitsTerminalFailureAfterConsecutiveRetryableErrors() = runBlocking {
        val pollRequests = AtomicInteger(0)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                if (request.path == "/api/jobs/0123456789abcdef") {
                    pollRequests.incrementAndGet()
                }
                return MockResponse()
                    .setResponseCode(500)
                    .setBody("""{"error":{"code":"INTERNAL","message":"Server down","retryable":true}}""")
            }
        }

        val client = SeraApiClient(
            sleeper = {},
            streamGraceMs = 100L,
            pollIntervalMs = 10L,
        )

        val emitted = withTimeout(2_000L) {
            client.observeJob(baseUrl, "0123456789abcdef").toList()
        }

        assertTrue(emitted.isNotEmpty())
        assertEquals(JobState.FAILED, emitted.last().state)
        assertNotNull(emitted.last().error)
        assertEquals(ErrorCodes.INTERNAL, emitted.last().error?.code)
        assertTrue(pollRequests.get() in 1..20)
    }

    @Test(timeout = 10_000)
    fun observeJobEmitsTerminalFailureAfterConsecutiveNetworkDisconnects() = runBlocking {
        val pollRequests = AtomicInteger(0)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                if (request.path == "/api/jobs/0123456789abcdef") {
                    pollRequests.incrementAndGet()
                }
                return MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST)
            }
        }

        val client = SeraApiClient(
            sleeper = {},
            streamGraceMs = 100L,
            pollIntervalMs = 10L,
        )

        val emitted = withTimeout(2_000L) {
            client.observeJob(baseUrl, "0123456789abcdef").toList()
        }

        assertTrue(emitted.isNotEmpty())
        assertEquals(JobState.FAILED, emitted.last().state)
        assertEquals(ErrorCodes.NETWORK_ERROR, emitted.last().error?.code)
        assertTrue(pollRequests.get() in 1..20)
    }

    @Test(timeout = 10_000)
    fun observeJobDoesNotStartPollingAfterImmediateTerminalSseEvent() = runBlocking {
        val pollRequests = AtomicInteger(0)
        val readyJobJson =
            """{"id":"0123456789abcdef","state":"ready","step":"Ready","progress":{"percent":100},"provider":"youtube","createdAt":"2026-11-28T00:00:00Z","updatedAt":"2026-11-28T00:00:05Z","result":{"downloadPath":"/api/jobs/0123456789abcdef/download","filename":"sample.mp4","sizeBytes":1024,"mimeType":"video/mp4","isArchive":false,"expiresAt":"2026-11-28T00:30:00Z"}}"""
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                return if (request.path == "/api/jobs/0123456789abcdef/events") {
                    MockResponse()
                        .setResponseCode(200)
                        .addHeader("Content-Type", "text/event-stream; charset=utf-8")
                        .setBody("event: done\ndata: {\"type\":\"done\",\"job\":$readyJobJson}\n\n")
                } else {
                    pollRequests.incrementAndGet()
                    MockResponse().setResponseCode(200).setBody(readyJobJson)
                }
            }
        }

        val client = SeraApiClient(
            sleeper = {},
            streamGraceMs = 30L,
            pollIntervalMs = 10L,
        )

        val emitted = withTimeout(2_000L) {
            client.observeJob(baseUrl, "0123456789abcdef").toList()
        }
        delay(100L)

        assertEquals(JobState.READY, emitted.last().state)
        assertEquals(0, pollRequests.get())
    }

    @Test(timeout = 10_000)
    fun observeJobEmitsTerminalTimeoutWhenTotalElapsedWaitTimeExceeded() = runBlocking {
        val pollRequests = AtomicInteger(0)
        val downloadingJson =
            """{"id":"0123456789abcdef","state":"downloading","step":"Downloading","progress":{"percent":40},"provider":"youtube","createdAt":"2026-11-28T00:00:00Z","updatedAt":"2026-11-28T00:00:01Z"}"""
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                return if (request.path == "/api/jobs/0123456789abcdef/events") {
                    MockResponse().setResponseCode(500)
                } else {
                    pollRequests.incrementAndGet()
                    MockResponse().setResponseCode(200).setBody(downloadingJson)
                }
            }
        }

        val clock = AtomicLong(1_000L)
        val client = SeraApiClient(
            sleeper = { ms -> clock.addAndGet(ms.coerceAtLeast(1_000L)) },
            streamGraceMs = 100L,
            pollIntervalMs = 1_000L,
            maxConsecutivePollFailures = 5,
            maxObserveDurationMs = 3_000L,
            nowMillis = { clock.get() },
        )

        val emitted = withTimeout(2_000L) {
            client.observeJob(baseUrl, "0123456789abcdef").toList()
        }

        assertTrue(emitted.size >= 2)
        assertEquals(JobState.FAILED, emitted.last().state)
        assertEquals(ErrorCodes.TIMEOUT, emitted.last().error?.code)
        assertEquals(40.0, emitted.last().progress.percent, 0.001)
        assertTrue(pollRequests.get() in 1..4)
    }

    @Test(timeout = 10_000)
    fun observeJobResetsConsecutiveFailureCounterAfterSuccessfulPoll() = runBlocking {
        val pollCalls = AtomicInteger(0)
        val downloadingJson =
            """{"id":"0123456789abcdef","state":"downloading","step":"Downloading","progress":{"percent":60},"provider":"youtube","createdAt":"2026-11-28T00:00:00Z","updatedAt":"2026-11-28T00:00:01Z"}"""
        val readyJson =
            """{"id":"0123456789abcdef","state":"ready","step":"Ready","progress":{"percent":100},"provider":"youtube","createdAt":"2026-11-28T00:00:00Z","updatedAt":"2026-11-28T00:00:05Z","result":{"downloadPath":"/api/jobs/0123456789abcdef/download","filename":"sample.mp4","sizeBytes":1024,"mimeType":"video/mp4","isArchive":false,"expiresAt":"2026-11-28T00:30:00Z"}}"""
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                if (request.path == "/api/jobs/0123456789abcdef/events") {
                    return MockResponse().setResponseCode(500)
                }
                return when (pollCalls.incrementAndGet()) {
                    1, 2, 4, 5 -> MockResponse().setResponseCode(500)
                    3 -> MockResponse().setResponseCode(200).setBody(downloadingJson)
                    else -> MockResponse().setResponseCode(200).setBody(readyJson)
                }
            }
        }

        val client = SeraApiClient(
            sleeper = {},
            streamGraceMs = 100L,
            pollIntervalMs = 10L,
            maxConsecutivePollFailures = 3,
        )

        val emitted = withTimeout(2_000L) {
            client.observeJob(baseUrl, "0123456789abcdef").toList()
        }

        assertEquals(JobState.READY, emitted.last().state)
        assertEquals(6, pollCalls.get())
    }

    @Test(timeout = 10_000)
    fun observeJobEnforcesOverallDeadlineDuringActiveSseStream() = runBlocking {
        val stateJson =
            """{"id":"0123456789abcdef","state":"downloading","step":"Downloading","progress":{"percent":25},"provider":"youtube","createdAt":"2026-12-26T00:00:00Z","updatedAt":"2026-12-26T00:00:01Z"}"""
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                return if (request.path == "/api/jobs/0123456789abcdef/events") {
                    MockResponse()
                        .setResponseCode(200)
                        .addHeader("Content-Type", "text/event-stream; charset=utf-8")
                        .setBody("event: state\ndata: {\"type\":\"state\",\"job\":$stateJson}\n\n")
                        .setSocketPolicy(SocketPolicy.KEEP_OPEN)
                } else {
                    MockResponse().setResponseCode(200).setBody(stateJson)
                }
            }
        }

        val client = SeraApiClient(
            sleeper = {},
            streamGraceMs = 500L,
            pollIntervalMs = 50L,
            maxObserveDurationMs = 250L,
        )

        val emitted = withTimeout(3_000L) {
            client.observeJob(baseUrl, "0123456789abcdef").toList()
        }

        assertTrue(emitted.isNotEmpty())
        assertEquals(JobState.FAILED, emitted.last().state)
        assertEquals(ErrorCodes.TIMEOUT, emitted.last().error?.code)
    }
}
