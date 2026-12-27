package dev.sera.toolkit.domain

import android.app.Application
import dev.sera.toolkit.data.DownloadTaskRecord
import dev.sera.toolkit.data.DownloadTaskStatus
import dev.sera.toolkit.data.GitHubUpdateChecker
import dev.sera.toolkit.data.SeraApiClient
import dev.sera.toolkit.data.ThemePreference
import dev.sera.toolkit.data.UserSettings
import dev.sera.toolkit.model.MediaKind
import dev.sera.toolkit.ui.ConnectionTestState
import dev.sera.toolkit.ui.MainViewModel
import dev.sera.toolkit.ui.MainViewModelPreferences
import dev.sera.toolkit.ui.ShareViewModel
import dev.sera.toolkit.worker.DownloadCoordinator
import dev.sera.toolkit.worker.DownloadWorker
import dev.sera.toolkit.worker.InMemoryDownloadTaskStore
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import kotlinx.coroutines.withTimeout
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

@OptIn(ExperimentalCoroutinesApi::class)
class Ac6CancellationTest {
    private lateinit var server: MockWebServer
    private lateinit var baseUrl: String

    @Before
    fun setUp() {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        server = MockWebServer()
        server.start()
        baseUrl = server.url("").toString().trimEnd('/')
    }

    @After
    fun tearDown() {
        server.shutdown()
        Dispatchers.resetMain()
    }

    @Test
    fun runCatchingCancellableCatchesRegularErrorsAndRethrowsCancellation() {
        val ok = runCatchingCancellable { 42 }
        assertEquals(42, ok.getOrNull())

        val failure = runCatchingCancellable { throw IllegalStateException("boom") }
        assertTrue(failure.isFailure)
        assertTrue(failure.exceptionOrNull() is IllegalStateException)

        var rethrown = false
        try {
            runCatchingCancellable { throw CancellationException("stop") }
        } catch (_: CancellationException) {
            rethrown = true
        }
        assertTrue(rethrown)
    }

    @Test(timeout = 10_000)
    fun observeJobPollingRethrowsCancellationExceptionInsteadOfSwallowing() = runBlocking {
        server.enqueue(MockResponse().setResponseCode(500).setBody("sse failed"))
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .setBody("""{"id":"0123456789abcdef","state":"downloading","step":"Downloading","progress":{"percent":10},"provider":"youtube","createdAt":"2026-11-28T00:00:00Z","updatedAt":"2026-11-28T00:00:01Z"}"""),
        )

        val sleepCalls = AtomicInteger(0)
        val enteredSleep = CompletableDeferred<Unit>()
        val client = SeraApiClient(
            sleeper = {
                sleepCalls.incrementAndGet()
                enteredSleep.complete(Unit)
                CompletableDeferred<Unit>().await()
            },
            streamGraceMs = 500L,
            pollIntervalMs = 10L,
        )

        val collector = launch {
            client.observeJob(baseUrl, "0123456789abcdef").collect()
        }
        withTimeout(3_000L) {
            enteredSleep.await()
        }
        collector.cancelAndJoin()

        assertEquals(1, sleepCalls.get())
    }

    @Test(timeout = 10_000)
    fun downloadWorkerSetForegroundRethrowsCancellationExceptionAtBothSites() = runBlocking {
        val readyJobJson =
            """{"id":"0123456789abcdef","state":"ready","step":"Ready","progress":{"percent":100},"provider":"youtube","createdAt":"2026-11-28T00:00:00Z","updatedAt":"2026-11-28T00:00:05Z","result":{"downloadPath":"/api/jobs/0123456789abcdef/download","filename":"sample.mp4","sizeBytes":1024,"mimeType":"video/mp4","isArchive":false,"expiresAt":"2026-11-28T00:30:00Z"}}"""
        server.enqueue(MockResponse().setResponseCode(202).setBody(readyJobJson))

        val initialTask = DownloadTaskRecord(
            id = "task-initial-fg",
            sourceUrl = "https://youtu.be/dQw4w9WgXcQ",
            serverUrl = baseUrl,
            title = "Initial FG Test",
            infoId = "info-1",
            optionIds = listOf("opt-1"),
            status = DownloadTaskStatus.QUEUED,
            createdAtEpochMs = 1L,
            updatedAtEpochMs = 1L,
        )
        val initialStore = InMemoryDownloadTaskStore(
            initialSettings = UserSettings(serverUrl = baseUrl),
            initialTasks = listOf(initialTask),
        )
        val client = SeraApiClient(sleeper = {}, streamGraceMs = 200L, pollIntervalMs = 10L)
        val coordinator = DownloadCoordinator(
            taskStore = initialStore,
            apiClient = client,
            scheduleWorkerAction = { _, _ -> },
            cancelWorkAction = {},
        )
        val initialFileSaved = AtomicBoolean(false)
        val initialPipeline = DownloadPipeline(
            apiClient = client,
            fileSaver = DeviceFileSaver { _, _, filename, mimeType, _, _ ->
                initialFileSaved.set(true)
                SavedMediaFile("content://downloads/1", filename, mimeType, 1024L)
            },
        )
        var initialCaughtCancellation = false
        try {
            DownloadWorker.runDownloadQueue(
                taskStore = initialStore,
                coordinator = coordinator,
                pipeline = initialPipeline,
                onSetForeground = { _, _, _, _, _ ->
                    throw CancellationException("initial setForeground cancelled")
                },
                onPostCompletion = { _, _, _, _, _ -> },
                onPostFailure = { _, _, _, _ -> },
            )
        } catch (_: CancellationException) {
            initialCaughtCancellation = true
        }
        assertFalse(initialFileSaved.get())
        assertEquals(0, server.requestCount)
        assertTrue(initialCaughtCancellation || initialStore.snapshotTasks().any { it.id == initialTask.id })

        val progressTask = DownloadTaskRecord(
            id = "task-progress-fg",
            sourceUrl = "https://youtu.be/dQw4w9WgXcQ",
            serverUrl = baseUrl,
            title = "Progress FG Test",
            infoId = "info-1",
            optionIds = listOf("opt-1"),
            status = DownloadTaskStatus.QUEUED,
            createdAtEpochMs = 2L,
            updatedAtEpochMs = 2L,
        )
        val secondTask = DownloadTaskRecord(
            id = "task-progress-fg-2",
            sourceUrl = "https://youtu.be/dQw4w9WgXcQ",
            serverUrl = baseUrl,
            title = "Second Task FG Test",
            infoId = "info-1",
            optionIds = listOf("opt-1"),
            status = DownloadTaskStatus.QUEUED,
            createdAtEpochMs = 3L,
            updatedAtEpochMs = 3L,
        )
        val progressStore = InMemoryDownloadTaskStore(
            initialSettings = UserSettings(serverUrl = baseUrl),
            initialTasks = listOf(progressTask, secondTask),
        )
        val progressCoordinator = DownloadCoordinator(
            taskStore = progressStore,
            apiClient = client,
            scheduleWorkerAction = { _, _ -> },
            cancelWorkAction = {},
        )
        val savedIds = mutableListOf<String>()
        val fgCalls = AtomicInteger(0)
        val progressPipeline = DownloadPipeline(
            apiClient = client,
            fileSaver = DeviceFileSaver { _, _, filename, mimeType, _, _ ->
                savedIds.add(filename)
                SavedMediaFile("content://downloads/${savedIds.size}", filename, mimeType, 1024L)
            },
        )
        try {
            DownloadWorker.runDownloadQueue(
                taskStore = progressStore,
                coordinator = progressCoordinator,
                pipeline = progressPipeline,
                onSetForeground = { _, _, _, _, _ ->
                    fgCalls.incrementAndGet()
                },
                onUpdateProgressNotification = { taskId, _, _, _, _ ->
                    if (taskId == secondTask.id) {
                        throw CancellationException("second task notification cancelled")
                    }
                },
                onPostCompletion = { _, _, _, _, _ -> },
                onPostFailure = { _, _, _, _ -> },
            )
        } catch (_: CancellationException) {
            Unit
        }
        assertEquals(1, fgCalls.get())
        assertEquals(1, savedIds.size)
    }

    @Test(timeout = 10_000)
    fun shareViewModelCancelsInfoDeferredWhenResolveJobCancels() = runBlocking {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                return when (request.path) {
                    "/api/info" -> MockResponse()
                        .setResponseCode(429)
                        .addHeader("Retry-After", "7")
                        .setBody("""{"error":{"code":"RATE_LIMITED","message":"Wait","retryable":true}}""")
                    "/api/media/info" -> MockResponse()
                        .setResponseCode(429)
                        .addHeader("Retry-After", "9")
                        .setBody("""{"error":{"code":"RATE_LIMITED","message":"Wait","retryable":true}}""")
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }

        val infoEntered = CompletableDeferred<Unit>()
        val mediaEntered = CompletableDeferred<Unit>()
        val infoCancelled = CompletableDeferred<Unit>()
        val client = SeraApiClient(
            sleeper = { ms ->
                if (ms == 7_000L) {
                    infoEntered.complete(Unit)
                    try {
                        CompletableDeferred<Unit>().await()
                    } catch (e: CancellationException) {
                        infoCancelled.complete(Unit)
                        throw e
                    }
                } else {
                    mediaEntered.complete(Unit)
                    CompletableDeferred<Unit>().await()
                }
            },
            streamGraceMs = 200L,
            pollIntervalMs = 10L,
        )
        val settings = UserSettings(serverUrl = baseUrl)
        val store = InMemoryDownloadTaskStore(initialSettings = settings)
        val coordinator = DownloadCoordinator(
            taskStore = store,
            apiClient = client,
            scheduleWorkerAction = { _, _ -> },
            cancelWorkAction = {},
        )
        val viewModel = ShareViewModel(
            application = Application(),
            settingsFlow = MutableStateFlow(settings),
            loadCurrentSettings = { settings },
            apiClient = client,
            downloadCoordinator = coordinator,
            markNotificationsPromptedAction = {},
        )

        viewModel.handleIncomingTexts(listOf("https://youtu.be/dQw4w9WgXcQ"))
        withTimeout(3_000L) {
            infoEntered.await()
            mediaEntered.await()
        }

        viewModel.handleIncomingTexts(listOf("plain text without url"))

        withTimeout(2_000L) {
            infoCancelled.await()
        }
        assertTrue(infoCancelled.isCompleted)
    }

    @Test(timeout = 10_000)
    fun mainViewModelCancelsInFlightConnectionTestOnSaveResetAndRetest() = runBlocking {
        val healthJson = """{"status":"ok","version":"2.9.9","uptimeSeconds":12,"checks":[]}"""
        val infoJson =
            """{"name":"sera","version":"2.9.9","providers":[],"limits":{"maxFilesizeBytes":1000,"maxDurationSeconds":600,"maxItemsPerJob":10,"retentionSeconds":3600}}"""

        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                return when (request.path) {
                    "/t1/health" -> MockResponse()
                        .setResponseCode(429)
                        .addHeader("Retry-After", "11")
                        .setBody("""{"error":{"code":"RATE_LIMITED","message":"Wait","retryable":true}}""")
                    "/t2/health" -> MockResponse()
                        .setResponseCode(429)
                        .addHeader("Retry-After", "12")
                        .setBody("""{"error":{"code":"RATE_LIMITED","message":"Wait","retryable":true}}""")
                    "/t3/health" -> MockResponse()
                        .setResponseCode(429)
                        .addHeader("Retry-After", "13")
                        .setBody("""{"error":{"code":"RATE_LIMITED","message":"Wait","retryable":true}}""")
                    "/t4/health", "/health" -> MockResponse().setResponseCode(200).setBody(healthJson)
                    "/t1/api/info", "/t2/api/info", "/t3/api/info", "/t4/api/info", "/api/info" ->
                        MockResponse().setResponseCode(200).setBody(infoJson)
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }

        val test1Entered = CompletableDeferred<Unit>()
        val test1Cancelled = CompletableDeferred<Unit>()
        val test2Entered = CompletableDeferred<Unit>()
        val test2Cancelled = CompletableDeferred<Unit>()
        val test3Entered = CompletableDeferred<Unit>()
        val test3Cancelled = CompletableDeferred<Unit>()

        val client = SeraApiClient(
            sleeper = { ms ->
                when (ms) {
                    11_000L -> {
                        test1Entered.complete(Unit)
                        try {
                            CompletableDeferred<Unit>().await()
                        } catch (e: CancellationException) {
                            test1Cancelled.complete(Unit)
                            throw e
                        }
                    }
                    12_000L -> {
                        test2Entered.complete(Unit)
                        try {
                            CompletableDeferred<Unit>().await()
                        } catch (e: CancellationException) {
                            test2Cancelled.complete(Unit)
                            throw e
                        }
                    }
                    13_000L -> {
                        test3Entered.complete(Unit)
                        try {
                            CompletableDeferred<Unit>().await()
                        } catch (e: CancellationException) {
                            test3Cancelled.complete(Unit)
                            throw e
                        }
                    }
                }
            },
            streamGraceMs = 200L,
            pollIntervalMs = 10L,
        )

        val prefs = FakeMainPreferences(UserSettings(serverUrl = baseUrl))
        val store = InMemoryDownloadTaskStore(initialSettings = UserSettings(serverUrl = baseUrl))
        val coordinator = DownloadCoordinator(
            taskStore = store,
            apiClient = client,
            scheduleWorkerAction = { _, _ -> },
            cancelWorkAction = {},
        )
        val viewModel = MainViewModel(
            application = Application(),
            preferences = prefs,
            apiClient = client,
            downloadCoordinator = coordinator,
            updateCheckerProvider = { GitHubUpdateChecker(OkHttpClient(), baseUrl) },
            stringProvider = { _, _ -> "ok" },
        )

        viewModel.testConnection("$baseUrl/t1")
        withTimeout(3_000L) { test1Entered.await() }
        assertEquals(ConnectionTestState.Testing, viewModel.connectionTestState.value)

        viewModel.saveServerUrl("$baseUrl/t4")
        withTimeout(2_000L) { test1Cancelled.await() }
        assertEquals(ConnectionTestState.Idle, viewModel.connectionTestState.value)

        viewModel.testConnection("$baseUrl/t2")
        withTimeout(3_000L) { test2Entered.await() }
        viewModel.resetServerUrl()
        withTimeout(2_000L) { test2Cancelled.await() }
        assertEquals(ConnectionTestState.Idle, viewModel.connectionTestState.value)

        viewModel.testConnection("$baseUrl/t3")
        withTimeout(3_000L) { test3Entered.await() }
        viewModel.testConnection("$baseUrl/t4")
        withTimeout(2_000L) { test3Cancelled.await() }
        val finalState = withTimeout(3_000L) {
            while (viewModel.connectionTestState.value !is ConnectionTestState.Success) {
                kotlinx.coroutines.delay(10L)
            }
            viewModel.connectionTestState.value
        }
        assertTrue(finalState is ConnectionTestState.Success)
    }

    private class FakeMainPreferences(initial: UserSettings) : MainViewModelPreferences {
        private val settingsState = MutableStateFlow(initial)
        override val settings: Flow<UserSettings> = settingsState
        override val history: Flow<List<HistoryEntry>> = MutableStateFlow(emptyList())
        override suspend fun setPreferredKind(kind: MediaKind?) {}
        override suspend fun removeHistoryEntry(jobId: String) {}
        override suspend fun clearHistory() {}
        override suspend fun setServerUrl(url: String) {
            settingsState.value = settingsState.value.copy(serverUrl = url)
        }
        override suspend fun resetServerUrl() {
            settingsState.value = settingsState.value.copy(serverUrl = "")
        }
        override suspend fun setThemePreference(preference: ThemePreference) {}
        override suspend fun setQuickDownload(enabled: Boolean) {}
        override suspend fun setWifiOnly(enabled: Boolean) {}
        override suspend fun setNotificationsPrompted(prompted: Boolean) {}
    }
}
