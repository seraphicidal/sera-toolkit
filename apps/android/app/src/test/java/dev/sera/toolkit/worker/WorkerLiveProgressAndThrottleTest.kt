package dev.sera.toolkit.worker

import androidx.work.ListenableWorker
import dev.sera.toolkit.data.DownloadTaskRecord
import dev.sera.toolkit.data.DownloadTaskStatus
import dev.sera.toolkit.data.SeraApiClient
import dev.sera.toolkit.data.TransferProgress
import dev.sera.toolkit.data.UserSettings
import dev.sera.toolkit.domain.DeviceFileSaver
import dev.sera.toolkit.domain.DownloadPipeline
import dev.sera.toolkit.domain.SavedMediaFile
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

class WorkerLiveProgressAndThrottleTest {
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
    fun progressTicksUpdateInMemoryFlowWithoutDataStoreWritesAndThrottleNotificationsBy600ms() = runBlocking {
        val readyJobJson =
            """{"id":"0123456789abcdef","state":"ready","step":"Ready","progress":{"percent":100},"provider":"youtube","createdAt":"2026-11-28T00:00:00Z","updatedAt":"2026-11-28T00:00:05Z","result":{"downloadPath":"/api/jobs/0123456789abcdef/download","filename":"sample.mp4","sizeBytes":100000,"mimeType":"video/mp4","isArchive":false,"expiresAt":"2026-11-28T00:30:00Z"}}"""
        server.enqueue(MockResponse().setResponseCode(202).setBody(readyJobJson))

        val task = DownloadTaskRecord(
            id = "task-live-progress",
            sourceUrl = "https://youtu.be/dQw4w9WgXcQ",
            serverUrl = baseUrl,
            title = "Sample Video",
            providerLabel = "YouTube",
            infoId = "info-1",
            optionIds = listOf("opt-1"),
            status = DownloadTaskStatus.QUEUED,
            createdAtEpochMs = 1L,
            updatedAtEpochMs = 1L,
        )
        val backingStore = InMemoryDownloadTaskStore(
            initialSettings = UserSettings(serverUrl = baseUrl),
            initialTasks = listOf(task),
        )
        val storeWrites = AtomicInteger(0)
        val countingStore = object : DownloadTaskStore by backingStore {
            override suspend fun updateDownloadTasks(
                transform: (List<DownloadTaskRecord>) -> List<DownloadTaskRecord>,
            ) {
                storeWrites.incrementAndGet()
                backingStore.updateDownloadTasks(transform)
            }
        }
        val client = SeraApiClient(sleeper = {}, streamGraceMs = 200L, pollIntervalMs = 10L)
        val coordinator = DownloadCoordinator(
            taskStore = countingStore,
            apiClient = client,
            scheduleWorkerAction = { _, _ -> },
            cancelWorkAction = {},
        )

        val clock = AtomicLong(10_000L)
        val observedLivePercents = mutableListOf<Int>()
        val writesBeforeTransfer = AtomicInteger(0)
        val writesAfterTransfer = AtomicInteger(0)

        val pipeline = DownloadPipeline(
            apiClient = client,
            fileSaver = DeviceFileSaver { _, _, filename, mimeType, _, onProgress ->
                val deadlineNs = System.nanoTime() + 2_000_000_000L
                while (
                    backingStore.currentDownloadTasks().singleOrNull { it.id == task.id }?.remoteJobId != "0123456789abcdef" &&
                    System.nanoTime() < deadlineNs
                ) {
                    kotlinx.coroutines.delay(5L)
                }
                writesBeforeTransfer.set(storeWrites.get())
                for (pct in 1..50) {
                    clock.addAndGet(50L)
                    onProgress(
                        TransferProgress(
                            percent = pct,
                            bytesRead = pct * 2_000L,
                            totalBytes = 100_000L,
                            speedBytesPerSecond = 200_000.0,
                            etaSeconds = (50 - pct).toDouble(),
                        ),
                    )
                    if (pct == 25 || pct == 50) {
                        val currentTask = coordinator.tasks.first().single { it.id == task.id }
                        observedLivePercents.add(currentTask.percent)
                    }
                }
                writesAfterTransfer.set(storeWrites.get())
                SavedMediaFile("content://downloads/1", filename, mimeType, 100_000L)
            },
        )

        val fgCalls = AtomicInteger(0)
        val notifiedPercents = CopyOnWriteArrayList<Int>()
        val result = DownloadWorker.runDownloadQueue(
            taskStore = countingStore,
            coordinator = coordinator,
            pipeline = pipeline,
            onSetForeground = { _, _, _, _, _ -> fgCalls.incrementAndGet() },
            onUpdateProgressNotification = { _, _, _, percent, _ -> notifiedPercents.add(percent) },
            onPostCompletion = { _, _, _, _, _ -> },
            onPostFailure = { _, _, _, _ -> },
            nowMillis = { clock.get() },
        )

        assertEquals(ListenableWorker.Result.success(), result)
        assertEquals(1, fgCalls.get())
        assertEquals(listOf(25, 50), observedLivePercents)
        assertEquals(
            "Expected zero DataStore writes during 50 progress ticks",
            writesBeforeTransfer.get(),
            writesAfterTransfer.get(),
        )
        assertTrue(
            "Expected throttled notifications (<= 5 across 2500ms at 600ms interval), got ${notifiedPercents.size}",
            notifiedPercents.size in 1..5,
        )
        assertTrue(coordinator.tasks.first().isEmpty())
    }
}
