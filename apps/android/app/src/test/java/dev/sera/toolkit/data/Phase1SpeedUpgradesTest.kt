package dev.sera.toolkit.data

import androidx.work.ListenableWorker
import dev.sera.toolkit.domain.DeviceFileSaver
import dev.sera.toolkit.domain.DownloadPipeline
import dev.sera.toolkit.domain.SavedMediaFile
import dev.sera.toolkit.worker.DownloadCoordinator
import dev.sera.toolkit.worker.DownloadWorker
import dev.sera.toolkit.worker.InMemoryDownloadTaskStore
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

class Phase1SpeedUpgradesTest {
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
    fun resolveMediaCachesEntriesCoalescesPrefetchAndSupportsForceRefresh() = runBlocking {
        val requests = AtomicInteger(0)
        val mediaJson =
            """{"id":"info-1","provider":"youtube","providerLabel":"YouTube","url":"https://youtu.be/abc","type":"single","title":"Clip","items":[],"expiresIn":120}"""
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                if (request.path == "/api/media/info") {
                    val n = requests.incrementAndGet()
                    return MockResponse()
                        .setResponseCode(200)
                        .setBody(mediaJson.replace("info-1", "info-$n"))
                }
                return MockResponse().setResponseCode(404)
            }
        }

        val clock = AtomicLong(1_000L)
        val client = SeraApiClient(
            sleeper = {},
            nowMillis = { clock.get() },
            resolveCacheTtlCapMs = 60_000L,
        )

        val prefetchJob = client.prefetchMedia(baseUrl, "https://youtu.be/abc", this)
        prefetchJob?.join()
        assertEquals(1, requests.get())

        val cached = client.resolveMedia(baseUrl, "https://youtu.be/abc")
        assertEquals("info-1", cached.id)
        assertEquals(1, requests.get())

        val forced = client.resolveMedia(baseUrl, "https://youtu.be/abc", forceRefresh = true)
        assertEquals("info-2", forced.id)
        assertEquals(2, requests.get())

        clock.addAndGet(61_000L)
        val expired = client.resolveMedia(baseUrl, "https://youtu.be/abc")
        assertEquals("info-3", expired.id)
        assertEquals(3, requests.get())
    }

    @Test(timeout = 10_000)
    fun downloadWorkerExecutesUpToThreeTasksConcurrently() = runBlocking {
        val readyJobJson =
            """{"id":"0123456789abcdef","state":"ready","step":"Ready","progress":{"percent":100},"provider":"youtube","createdAt":"2026-11-28T00:00:00Z","updatedAt":"2026-11-28T00:00:05Z","result":{"downloadPath":"/api/jobs/0123456789abcdef/download","filename":"sample.mp4","sizeBytes":1024,"mimeType":"video/mp4","isArchive":false,"expiresAt":"2026-11-28T00:30:00Z"}}"""
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                return if (request.path == "/api/jobs") {
                    MockResponse().setResponseCode(202).setBody(readyJobJson)
                } else {
                    MockResponse().setResponseCode(404)
                }
            }
        }

        val tasks = (1..3).map { idx ->
            DownloadTaskRecord(
                id = "task-$idx",
                sourceUrl = "https://youtu.be/vid$idx",
                serverUrl = baseUrl,
                title = "Video $idx",
                infoId = "info-$idx",
                optionIds = listOf("opt-1"),
                status = DownloadTaskStatus.QUEUED,
                createdAtEpochMs = idx.toLong(),
                updatedAtEpochMs = idx.toLong(),
            )
        }
        val store = InMemoryDownloadTaskStore(
            initialSettings = UserSettings(serverUrl = baseUrl),
            initialTasks = tasks,
        )
        val client = SeraApiClient(sleeper = {}, streamGraceMs = 200L, pollIntervalMs = 10L)
        val coordinator = DownloadCoordinator(
            taskStore = store,
            apiClient = client,
            scheduleWorkerAction = { _, _ -> },
            cancelWorkAction = {},
        )

        val entered = AtomicInteger(0)
        val peakActive = AtomicInteger(0)
        val currentActive = AtomicInteger(0)
        val allThreeEntered = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()

        val pipeline = DownloadPipeline(
            apiClient = client,
            fileSaver = DeviceFileSaver { _, _, filename, mimeType, _, _ ->
                val active = currentActive.incrementAndGet()
                peakActive.accumulateAndGet(active, ::maxOf)
                if (entered.incrementAndGet() == 3) {
                    allThreeEntered.complete(Unit)
                }
                release.await()
                currentActive.decrementAndGet()
                SavedMediaFile("content://downloads/$filename", filename, mimeType, 1024L)
            },
        )

        val workerDeferred = async(Dispatchers.Default) {
            DownloadWorker.runDownloadQueue(
                taskStore = store,
                coordinator = coordinator,
                pipeline = pipeline,
                onSetForeground = { _, _, _, _, _ -> },
                onPostCompletion = { _, _, _, _, _ -> },
                onPostFailure = { _, _, _, _ -> },
            )
        }

        withTimeout(3_000L) { allThreeEntered.await() }
        release.complete(Unit)
        val result = withTimeout(5_000L) { workerDeferred.await() }

        assertEquals(ListenableWorker.Result.success(), result)
        assertEquals(3, peakActive.get())
    }

    @Test
    fun parallelRangeThresholdIsLoweredToFourMegabytes() {
        assertEquals(4L * 1024L * 1024L, ResumableDownloader.DEFAULT_PARALLEL_MIN_SIZE_BYTES)
        assertTrue(ResumableDownloader.DEFAULT_PARALLEL_FOUR_WAY_MIN_SIZE_BYTES <= 16L * 1024L * 1024L)
    }
}
