package dev.sera.toolkit.worker

import androidx.work.ListenableWorker
import dev.sera.toolkit.data.DownloadTaskRecord
import dev.sera.toolkit.data.DownloadTaskStatus
import dev.sera.toolkit.data.SeraApiClient
import dev.sera.toolkit.data.UserSettings
import dev.sera.toolkit.domain.DeviceFileSaver
import dev.sera.toolkit.domain.DownloadPipeline
import dev.sera.toolkit.domain.SavedMediaFile
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

class Ac3WorkerCoordinatorRaceTest {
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
    fun cancellingNeverStartedQueuedTaskDoesNotLeakCancelledTaskId() = runBlocking {
        val task = sampleTask("task-queued-leak")
        val store = InMemoryDownloadTaskStore(
            initialSettings = UserSettings(serverUrl = baseUrl),
            initialTasks = listOf(task),
        )
        val client = SeraApiClient(sleeper = {}, streamGraceMs = 200L, pollIntervalMs = 10L)
        val cancelWorkCalls = AtomicInteger(0)
        val coordinator = DownloadCoordinator(
            taskStore = store,
            apiClient = client,
            scheduleWorkerAction = { _, _ -> },
            cancelWorkAction = { cancelWorkCalls.incrementAndGet() },
        )

        coordinator.cancelTask(task.id)

        assertTrue(store.snapshotTasks().isEmpty())
        assertEquals(1, cancelWorkCalls.get())
        assertFalse(coordinator.isTaskCancelledByUser(task.id))
    }

    @Test(timeout = 10_000)
    fun cancellingTaskBetweenClaimAndChildRegistrationNeverRunsPipeline() = runBlocking {
        val readyJobJson =
            """{"id":"0123456789abcdef","state":"ready","step":"Ready","progress":{"percent":100},"provider":"youtube","createdAt":"2026-11-28T00:00:00Z","updatedAt":"2026-11-28T00:00:05Z","result":{"downloadPath":"/api/jobs/0123456789abcdef/download","filename":"sample.mp4","sizeBytes":1024,"mimeType":"video/mp4","isArchive":false,"expiresAt":"2026-11-28T00:30:00Z"}}"""
        server.enqueue(MockResponse().setResponseCode(202).setBody(readyJobJson))

        val task = sampleTask("task-claim-gap")
        val store = InMemoryDownloadTaskStore(
            initialSettings = UserSettings(serverUrl = baseUrl),
            initialTasks = listOf(task),
        )
        val client = SeraApiClient(sleeper = {}, streamGraceMs = 200L, pollIntervalMs = 10L)
        val coordinator = DownloadCoordinator(
            taskStore = store,
            apiClient = client,
            scheduleWorkerAction = { _, _ -> },
            cancelWorkAction = {},
        )
        val fileSaved = AtomicBoolean(false)
        val pipeline = DownloadPipeline(
            apiClient = client,
            fileSaver = DeviceFileSaver { _, _, filename, mimeType, _, _ ->
                fileSaved.set(true)
                SavedMediaFile("content://downloads/1", filename, mimeType, 1024L)
            },
        )

        val fgCalls = AtomicInteger(0)
        val result = DownloadWorker.runDownloadQueue(
            taskStore = store,
            coordinator = coordinator,
            pipeline = pipeline,
            onSetForeground = { taskId, _, _, _, _ ->
                if (fgCalls.incrementAndGet() == 1) {
                    coordinator.cancelTask(taskId)
                }
            },
            onPostCompletion = { _, _, _, _, _ -> },
            onPostFailure = { _, _, _, _ -> },
        )

        assertEquals(ListenableWorker.Result.success(), result)
        assertFalse(fileSaved.get())
        assertEquals(0, server.requestCount)
        assertFalse(coordinator.isTaskCancelledByUser(task.id))
    }

    @Test(timeout = 10_000)
    fun atomicClaimSkipsTaskCancelledBeforeClaimRuns() = runBlocking {
        val readyJobJson =
            """{"id":"0123456789abcdef","state":"ready","step":"Ready","progress":{"percent":100},"provider":"youtube","createdAt":"2026-11-28T00:00:00Z","updatedAt":"2026-11-28T00:00:05Z","result":{"downloadPath":"/api/jobs/0123456789abcdef/download","filename":"sample.mp4","sizeBytes":1024,"mimeType":"video/mp4","isArchive":false,"expiresAt":"2026-11-28T00:30:00Z"}}"""
        server.enqueue(MockResponse().setResponseCode(202).setBody(readyJobJson))

        val task1 = sampleTask("task-cancelled-before-claim")
        val task2 = sampleTask("task-kept").copy(createdAtEpochMs = 2L, updatedAtEpochMs = 2L)
        val store = InMemoryDownloadTaskStore(
            initialSettings = UserSettings(serverUrl = baseUrl),
            initialTasks = listOf(task1, task2),
        )
        val client = SeraApiClient(sleeper = {}, streamGraceMs = 200L, pollIntervalMs = 10L)
        val coordinator = DownloadCoordinator(
            taskStore = store,
            apiClient = client,
            scheduleWorkerAction = { _, _ -> },
            cancelWorkAction = {},
        )
        val startedTaskIds = mutableListOf<String>()
        val pipeline = DownloadPipeline(
            apiClient = client,
            fileSaver = DeviceFileSaver { _, _, filename, mimeType, _, _ ->
                SavedMediaFile("content://downloads/1", filename, mimeType, 1024L)
            },
        )

        val updateCalls = AtomicInteger(0)
        val gatedStore = object : DownloadTaskStore by store {
            override suspend fun updateDownloadTasks(
                transform: (List<DownloadTaskRecord>) -> List<DownloadTaskRecord>,
            ) {
                if (updateCalls.incrementAndGet() == 2) {
                    coordinator.cancelTask(task1.id)
                }
                store.updateDownloadTasks(transform)
            }
        }

        val result = DownloadWorker.runDownloadQueue(
            taskStore = gatedStore,
            coordinator = coordinator,
            pipeline = pipeline,
            onSetForeground = { taskId, _, _, _, _ ->
                if (taskId !in startedTaskIds) startedTaskIds.add(taskId)
            },
            onPostCompletion = { _, _, _, _, _ -> },
            onPostFailure = { _, _, _, _ -> },
        )

        assertEquals(ListenableWorker.Result.success(), result)
        assertEquals(listOf(task2.id), startedTaskIds)
        assertFalse(coordinator.isTaskCancelledByUser(task1.id))
    }

    @Test(timeout = 10_000)
    fun registerRunningTaskCancelsLazyChildBeforeStartIfAlreadyCancelled() = runBlocking {
        val task = sampleTask("task-lazy-cancel")
        val store = InMemoryDownloadTaskStore(
            initialSettings = UserSettings(serverUrl = baseUrl),
            initialTasks = listOf(task),
        )
        val client = SeraApiClient(sleeper = {}, streamGraceMs = 200L, pollIntervalMs = 10L)
        val coordinator = DownloadCoordinator(
            taskStore = store,
            apiClient = client,
            scheduleWorkerAction = { _, _ -> },
            cancelWorkAction = {},
        )
        coordinator.markTaskActive(task.id)
        coordinator.cancelTask(task.id)

        val bodyExecuted = AtomicBoolean(false)
        val lazyJob = launch(start = CoroutineStart.LAZY) {
            bodyExecuted.set(true)
        }
        val shouldStart = coordinator.registerRunningTask(task.id, lazyJob)
        if (shouldStart) {
            lazyJob.start()
        }
        lazyJob.join()
        coordinator.unregisterRunningTask(task.id, lazyJob)
        assertTrue(coordinator.isTaskCancelledByUser(task.id))
        coordinator.finishTask(task.id)

        assertFalse(shouldStart)
        assertFalse(bodyExecuted.get())
        assertTrue(lazyJob.isCancelled)
        assertFalse(coordinator.isTaskCancelledByUser(task.id))
    }

    @Test(timeout = 10_000)
    fun userCancelWithConcurrentWorkerCancelDoesNotReturnRetryOrLeakId() = runBlocking {
        server.enqueue(
            MockResponse()
                .setResponseCode(429)
                .addHeader("Retry-After", "5")
                .setBody("""{"error":{"code":"RATE_LIMITED","message":"Wait","retryable":true}}"""),
        )

        val task = sampleTask("task-user-worker-cancel")
        val store = InMemoryDownloadTaskStore(
            initialSettings = UserSettings(serverUrl = baseUrl),
            initialTasks = listOf(task),
        )
        val pipelineRunning = CompletableDeferred<Unit>()
        val client = SeraApiClient(
            sleeper = {
                pipelineRunning.complete(Unit)
                CompletableDeferred<Unit>().await()
            },
            streamGraceMs = 200L,
            pollIntervalMs = 10L,
        )
        val coordinator = DownloadCoordinator(
            taskStore = store,
            apiClient = client,
            scheduleWorkerAction = { _, _ -> },
            cancelWorkAction = {},
        )
        val pipeline = DownloadPipeline(
            apiClient = client,
            fileSaver = DeviceFileSaver { _, _, filename, mimeType, _, _ ->
                SavedMediaFile("content://downloads/1", filename, mimeType, 1024L)
            },
        )

        val workerResult = AtomicReference<ListenableWorker.Result?>(null)
        val workerJob = launch(Dispatchers.Default) {
            workerResult.set(
                DownloadWorker.runDownloadQueue(
                    taskStore = store,
                    coordinator = coordinator,
                    pipeline = pipeline,
                    onSetForeground = { _, _, _, _, _ -> },
                    onPostCompletion = { _, _, _, _, _ -> },
                    onPostFailure = { _, _, _, _ -> },
                ),
            )
        }

        withTimeout(3_000L) { pipelineRunning.await() }
        coordinator.cancelTask(task.id)
        workerJob.cancel()
        withTimeout(3_000L) { workerJob.join() }

        assertNotEquals(ListenableWorker.Result.retry(), workerResult.get())
        assertTrue(store.snapshotTasks().isEmpty())
        assertFalse(coordinator.isTaskCancelledByUser(task.id))
    }

    @Test(timeout = 10_000)
    fun workerOnlyCancellationStillRequeuesTaskAndReturnsRetry() = runBlocking {
        server.enqueue(
            MockResponse()
                .setResponseCode(429)
                .addHeader("Retry-After", "5")
                .setBody("""{"error":{"code":"RATE_LIMITED","message":"Wait","retryable":true}}"""),
        )

        val task = sampleTask("task-worker-only-cancel")
        val store = InMemoryDownloadTaskStore(
            initialSettings = UserSettings(serverUrl = baseUrl),
            initialTasks = listOf(task),
        )
        val pipelineRunning = CompletableDeferred<Unit>()
        val client = SeraApiClient(
            sleeper = {
                pipelineRunning.complete(Unit)
                CompletableDeferred<Unit>().await()
            },
            streamGraceMs = 200L,
            pollIntervalMs = 10L,
        )
        val coordinator = DownloadCoordinator(
            taskStore = store,
            apiClient = client,
            scheduleWorkerAction = { _, _ -> },
            cancelWorkAction = {},
        )
        val pipeline = DownloadPipeline(
            apiClient = client,
            fileSaver = DeviceFileSaver { _, _, filename, mimeType, _, _ ->
                SavedMediaFile("content://downloads/1", filename, mimeType, 1024L)
            },
        )

        val workerResult = AtomicReference<ListenableWorker.Result?>(null)
        val workerJob = launch(Dispatchers.Default) {
            workerResult.set(
                DownloadWorker.runDownloadQueue(
                    taskStore = store,
                    coordinator = coordinator,
                    pipeline = pipeline,
                    onSetForeground = { _, _, _, _, _ -> },
                    onPostCompletion = { _, _, _, _, _ -> },
                    onPostFailure = { _, _, _, _ -> },
                ),
            )
        }

        withTimeout(3_000L) { pipelineRunning.await() }
        workerJob.cancel()
        withTimeout(3_000L) { workerJob.join() }

        assertEquals(ListenableWorker.Result.retry(), workerResult.get())
        val stored = store.snapshotTasks().firstOrNull { it.id == task.id }
        assertEquals(DownloadTaskStatus.QUEUED, stored?.status)
    }

    @Test(timeout = 10_000)
    fun retryTaskIgnoresRunningAndQueuedTasksAndRequeuesFailed() = runBlocking {
        val running = sampleTask("task-running").copy(status = DownloadTaskStatus.RUNNING)
        val failed = sampleTask("task-failed").copy(status = DownloadTaskStatus.FAILED)
        val store = InMemoryDownloadTaskStore(
            initialSettings = UserSettings(serverUrl = baseUrl),
            initialTasks = listOf(running, failed),
        )
        val client = SeraApiClient(sleeper = {}, streamGraceMs = 200L, pollIntervalMs = 10L)
        val scheduleCalls = AtomicInteger(0)
        val coordinator = DownloadCoordinator(
            taskStore = store,
            apiClient = client,
            scheduleWorkerAction = { _, _ -> scheduleCalls.incrementAndGet() },
            cancelWorkAction = {},
        )

        coordinator.retryTask(running.id)
        assertEquals(0, scheduleCalls.get())
        assertEquals(DownloadTaskStatus.RUNNING, store.snapshotTasks().first { it.id == running.id }.status)

        coordinator.retryTask(failed.id)
        assertEquals(1, scheduleCalls.get())
        assertEquals(DownloadTaskStatus.QUEUED, store.snapshotTasks().first { it.id == failed.id }.status)
    }

    @Test(timeout = 10_000)
    fun workerStopsClaimingQueuedTasksWhenWifiOnlyEnabledOnMeteredNetwork() = runBlocking {
        val queued = sampleTask("task-metered-stop")
        val store = InMemoryDownloadTaskStore(
            initialSettings = UserSettings(serverUrl = baseUrl, wifiOnly = true),
            initialTasks = listOf(queued),
        )
        val client = SeraApiClient(sleeper = {}, streamGraceMs = 200L, pollIntervalMs = 10L)
        val rescheduledWifiOnly = AtomicBoolean(false)
        val coordinator = DownloadCoordinator(
            taskStore = store,
            apiClient = client,
            scheduleWorkerAction = { wifiOnly, replace ->
                if (wifiOnly && replace) rescheduledWifiOnly.set(true)
            },
            cancelWorkAction = {},
        )
        val pipeline = DownloadPipeline(
            apiClient = client,
            fileSaver = DeviceFileSaver { _, _, filename, mimeType, _, _ ->
                SavedMediaFile("content://downloads/1", filename, mimeType, 1024L)
            },
        )

        val result = DownloadWorker.runDownloadQueue(
            taskStore = store,
            coordinator = coordinator,
            pipeline = pipeline,
            isNetworkMetered = { true },
            onSetForeground = { _, _, _, _, _ -> },
            onPostCompletion = { _, _, _, _, _ -> },
            onPostFailure = { _, _, _, _ -> },
        )

        assertEquals(ListenableWorker.Result.success(), result)
        assertTrue(rescheduledWifiOnly.get())
        assertEquals(DownloadTaskStatus.QUEUED, store.snapshotTasks().single().status)
        assertEquals(0, server.requestCount)
    }

    private fun sampleTask(id: String): DownloadTaskRecord {
        return DownloadTaskRecord(
            id = id,
            sourceUrl = "https://youtu.be/dQw4w9WgXcQ",
            serverUrl = baseUrl,
            title = "Sample",
            infoId = "info-1",
            optionIds = listOf("opt-1"),
            status = DownloadTaskStatus.QUEUED,
            createdAtEpochMs = 1L,
            updatedAtEpochMs = 1L,
        )
    }
}
