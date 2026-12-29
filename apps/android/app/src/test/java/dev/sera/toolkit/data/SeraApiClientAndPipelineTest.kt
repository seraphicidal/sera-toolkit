package dev.sera.toolkit.data

import dev.sera.toolkit.domain.DeviceFileSaver
import dev.sera.toolkit.domain.DownloadPipeline
import dev.sera.toolkit.domain.PipelineProgress
import dev.sera.toolkit.domain.PipelineResult
import dev.sera.toolkit.domain.SavedMediaFile
import dev.sera.toolkit.domain.SelectionLogic
import dev.sera.toolkit.model.CreateJobRequest
import dev.sera.toolkit.model.DownloadOption
import dev.sera.toolkit.model.ErrorCodes
import dev.sera.toolkit.model.JobState
import dev.sera.toolkit.model.MAX_FILENAME_LENGTH
import dev.sera.toolkit.model.MediaInfo
import dev.sera.toolkit.model.MediaInfoType
import dev.sera.toolkit.model.MediaItem
import dev.sera.toolkit.model.MediaKind
import dev.sera.toolkit.model.PackagingMode
import dev.sera.toolkit.model.SeraJson
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

class SeraApiClientAndPipelineTest {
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

    @Test(timeout = 15_000)
    fun resolvesMediaAndCreatesJobWith202() = runBlocking {
        server.enqueue(MockResponse().setResponseCode(200).setBody(sampleMediaInfoJson("info-1", "opt-1080")))
        server.enqueue(MockResponse().setResponseCode(202).setBody(sampleJobJson("0123456789abcdef", "queued", 0)))

        val client = SeraApiClient(
            sleeper = {},
            streamGraceMs = 200L,
            pollIntervalMs = 10L,
        )

        val info = client.resolveMedia(baseUrl, "https://youtu.be/dQw4w9WgXcQ")
        assertEquals("info-1", info.id)
        assertEquals("Sample Video", info.title)

        val job = client.createJob(
            baseUrl,
            CreateJobRequest(infoId = info.id, optionIds = listOf("opt-1080")),
        )
        assertEquals("0123456789abcdef", job.id)
        assertEquals(JobState.QUEUED, job.state)

        val req1 = server.takeRequest()
        assertEquals("/api/media/info", req1.path)
        val req2 = server.takeRequest()
        assertEquals("/api/jobs", req2.path)
    }

    @Test(timeout = 15_000)
    fun observeJobStreamsSseEventsIncludingPingUntilDone() = runBlocking {
        val ssePayload = buildString {
            append(": ping\n\n")
            append("event: state\n")
            append("data: {\"type\":\"state\",\"job\":${sampleJobJson("0123456789abcdef", "downloading", 25)}}\n\n")
            append("event: progress\n")
            append("data: {\"type\":\"progress\",\"job\":${sampleJobJson("0123456789abcdef", "downloading", 75)}}\n\n")
            append("event: done\n")
            append("data: {\"type\":\"done\",\"job\":${sampleReadyJobJson("0123456789abcdef")}}\n\n")
        }
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .addHeader("Content-Type", "text/event-stream; charset=utf-8")
                .setBody(ssePayload),
        )

        val client = SeraApiClient(sleeper = {}, streamGraceMs = 500L, pollIntervalMs = 10L)
        val emitted = client.observeJob(baseUrl, "0123456789abcdef").toList()

        assertTrue(emitted.size >= 2)
        assertEquals(JobState.READY, emitted.last().state)
        assertEquals("/api/jobs/0123456789abcdef/download", emitted.last().result?.downloadPath)
    }

    @Test(timeout = 15_000)
    fun observeJobFallsBackToPollingWhenSseFails() = runBlocking {
        server.enqueue(MockResponse().setResponseCode(500).setBody("Internal error"))
        server.enqueue(MockResponse().setResponseCode(200).setBody(sampleJobJson("abcdef0123456789", "downloading", 55)))
        server.enqueue(MockResponse().setResponseCode(200).setBody(sampleReadyJobJson("abcdef0123456789")))

        val client = SeraApiClient(sleeper = {}, streamGraceMs = 500L, pollIntervalMs = 10L)
        val emitted = client.observeJob(baseUrl, "abcdef0123456789").toList()

        assertEquals(JobState.DOWNLOADING, emitted.first().state)
        assertEquals(JobState.READY, emitted.last().state)
        assertEquals("/api/jobs/abcdef0123456789/events", server.takeRequest().path)
        assertEquals("/api/jobs/abcdef0123456789", server.takeRequest().path)
        assertEquals("/api/jobs/abcdef0123456789", server.takeRequest().path)
    }

    @Test(timeout = 15_000)
    fun honors429RetryAfterHeaderBeforeRetrying() = runBlocking {
        val sleptMs = mutableListOf<Long>()
        server.enqueue(
            MockResponse()
                .setResponseCode(429)
                .addHeader("Retry-After", "3")
                .setBody("""{"error":{"code":"RATE_LIMITED","message":"Slow down","retryable":true}}"""),
        )
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .setBody(sampleMediaInfoJson("info-after-429", "opt-1080")),
        )

        val client = SeraApiClient(
            sleeper = { ms -> sleptMs.add(ms) },
            streamGraceMs = 200L,
            pollIntervalMs = 10L,
        )

        val info = client.resolveMedia(baseUrl, "https://youtu.be/dQw4w9WgXcQ")
        assertEquals("info-after-429", info.id)
        assertEquals(listOf(3_000L), sleptMs)
    }

    @Test(timeout = 15_000)
    fun pipelineRecoversOnceWhenJobReturns404AfterIpChange() = runBlocking {
        server.enqueue(MockResponse().setResponseCode(202).setBody(sampleJobJson("1111111111111111", "queued", 0)))
        server.enqueue(
            MockResponse()
                .setResponseCode(404)
                .setBody("""{"error":{"code":"NOT_FOUND","message":"That download has expired.","retryable":false}}"""),
        )
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .setBody(sampleMediaInfoJson("info-refreshed", "opt-1080-fresh")),
        )
        server.enqueue(
            MockResponse()
                .setResponseCode(202)
                .setBody(sampleJobJson("2222222222222222", "queued", 0)),
        )
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .addHeader("Content-Type", "text/event-stream; charset=utf-8")
                .setBody("event: done\ndata: {\"type\":\"done\",\"job\":${sampleReadyJobJson("2222222222222222")}}\n\n"),
        )

        val client = SeraApiClient(sleeper = {}, streamGraceMs = 200L, pollIntervalMs = 10L)
        val savedPaths = mutableListOf<String>()
        val pipeline = DownloadPipeline(
            apiClient = client,
            fileSaver = DeviceFileSaver { _, downloadPath, filename, mimeType, _, _ ->
                savedPaths.add(downloadPath)
                SavedMediaFile("content://downloads/1", filename, mimeType, 1024L)
            },
        )

        val task = DownloadTaskRecord(
            id = "task-1",
            sourceUrl = "https://youtu.be/dQw4w9WgXcQ",
            serverUrl = baseUrl,
            title = "Sample Video",
            providerLabel = "YouTube",
            infoId = "info-initial",
            optionIds = listOf("opt-1080-old"),
            selectedKind = MediaKind.VIDEO,
            selectedQualityLabel = "1080p",
        )

        val result = pipeline.execute(task)
        assertTrue(result is PipelineResult.Completed)
        val completed = result as PipelineResult.Completed
        assertEquals("2222222222222222", completed.jobId)
        assertEquals(listOf("/api/jobs/2222222222222222/download"), savedPaths)

        val req1 = server.takeRequest()
        assertEquals("/api/jobs", req1.path)
        assertTrue(req1.body.readUtf8().contains("opt-1080-old"))
        val reqEvents = server.takeRequest()
        assertEquals("/api/jobs/1111111111111111/events", reqEvents.path)
        val reqResolve = server.takeRequest()
        assertEquals("/api/media/info", reqResolve.path)
        val reqRecreate = server.takeRequest()
        assertEquals("/api/jobs", reqRecreate.path)
        val recreateBody = reqRecreate.body.readUtf8()
        assertTrue(recreateBody.contains("info-refreshed"))
        assertTrue(recreateBody.contains("opt-1080-fresh"))
    }

    @Test(timeout = 15_000)
    fun pipelineRecoversOnceWhenCreateJobReturnsExpiredAndFailsOnSecondExpiry() = runBlocking {
        server.enqueue(
            MockResponse()
                .setResponseCode(410)
                .setBody("""{"error":{"code":"EXPIRED","message":"Token expired.","retryable":true}}"""),
        )
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .setBody(sampleMediaInfoJson("info-2", "opt-audio-fresh")),
        )
        server.enqueue(
            MockResponse()
                .setResponseCode(410)
                .setBody("""{"error":{"code":"EXPIRED","message":"Still expired.","retryable":true}}"""),
        )

        val client = SeraApiClient(sleeper = {}, streamGraceMs = 200L, pollIntervalMs = 10L)
        val pipeline = DownloadPipeline(
            apiClient = client,
            fileSaver = DeviceFileSaver { _, _, filename, mimeType, _, _ ->
                SavedMediaFile("content://downloads/1", filename, mimeType, 100L)
            },
        )
        val task = DownloadTaskRecord(
            id = "task-2",
            sourceUrl = "https://youtu.be/dQw4w9WgXcQ",
            serverUrl = baseUrl,
            title = "Sample",
            infoId = "info-old",
            optionIds = listOf("opt-old"),
            selectedKind = MediaKind.AUDIO,
            selectedQualityLabel = "MP3 320kbps",
        )

        val result = pipeline.execute(task)
        assertTrue(result is PipelineResult.Failed)
        val failed = result as PipelineResult.Failed
        assertEquals(ErrorCodes.EXPIRED, failed.error.code)
        assertEquals("Still expired.", failed.error.message)
        assertEquals(3, server.requestCount)
    }

    @Test(timeout = 15_000)
    fun executeJsonMapsMidBodyIoFailureToNetworkFailureException() = runBlocking {
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .setHeader("Content-Length", 4096)
                .setBody("""{"status":"ok","version":"2.0.0"""")
                .setSocketPolicy(SocketPolicy.DISCONNECT_DURING_RESPONSE_BODY),
        )

        val client = SeraApiClient(sleeper = {}, streamGraceMs = 200L, pollIntervalMs = 10L)
        var caught: Throwable? = null
        try {
            client.fetchHealth(baseUrl)
        } catch (t: Throwable) {
            caught = t
        }
        assertTrue(caught is SeraApiException)
        val apiEx = caught as SeraApiException
        assertEquals(ErrorCodes.NETWORK_ERROR, apiEx.apiError.code)
        assertTrue(apiEx.apiError.retryable)
    }

    @Test(timeout = 15_000)
    fun fetchServiceInfoCachesWithinTtlAndHonorsForceRefreshAndInvalidation() = runBlocking {
        val infoV1 =
            """{"name":"sera","version":"2.0.1","providers":[],"limits":{"maxFilesizeBytes":1000,"maxDurationSeconds":600,"maxItemsPerJob":10,"retentionSeconds":3600}}"""
        val infoV2 =
            """{"name":"sera","version":"2.0.2","providers":[],"limits":{"maxFilesizeBytes":2000,"maxDurationSeconds":600,"maxItemsPerJob":20,"retentionSeconds":3600}}"""
        val infoV3 =
            """{"name":"sera","version":"2.0.3","providers":[],"limits":{"maxFilesizeBytes":3000,"maxDurationSeconds":600,"maxItemsPerJob":30,"retentionSeconds":3600}}"""
        val infoV4 =
            """{"name":"sera","version":"2.0.4","providers":[],"limits":{"maxFilesizeBytes":4000,"maxDurationSeconds":600,"maxItemsPerJob":40,"retentionSeconds":3600}}"""

        server.enqueue(MockResponse().setResponseCode(200).setBody(infoV1))
        server.enqueue(MockResponse().setResponseCode(200).setBody(infoV2))
        server.enqueue(MockResponse().setResponseCode(200).setBody(infoV3))
        server.enqueue(MockResponse().setResponseCode(200).setBody(infoV4))

        val clock = AtomicLong(1_000L)
        val client = SeraApiClient(
            sleeper = {},
            nowMillis = { clock.get() },
            serviceInfoCacheTtlMs = 60_000L,
        )

        val first = client.fetchServiceInfo(baseUrl)
        assertEquals("2.0.1", first.version)
        assertEquals(1, server.requestCount)

        clock.addAndGet(30_000L)
        val cached = client.fetchServiceInfo("$baseUrl/")
        assertEquals("2.0.1", cached.version)
        assertEquals(1, server.requestCount)

        val forced = client.fetchServiceInfo(baseUrl, forceRefresh = true)
        assertEquals("2.0.2", forced.version)
        assertEquals(2, server.requestCount)

        client.invalidateServiceInfoCache(baseUrl)
        val afterInvalidate = client.fetchServiceInfo(baseUrl)
        assertEquals("2.0.3", afterInvalidate.version)
        assertEquals(3, server.requestCount)

        clock.addAndGet(61_000L)
        val afterExpiry = client.fetchServiceInfo(baseUrl)
        assertEquals("2.0.4", afterExpiry.version)
        assertEquals(4, server.requestCount)
    }

    @Test(timeout = 15_000)
    fun pipelineDownloadsIndividualCarouselConcurrentlyPreservingOrderAndRecovery() = runBlocking {
        val multiFilesJson = (1..5).joinToString(",") { idx ->
            """{"name":"slide-$idx.jpg","downloadPath":"/api/jobs/3333333333333333/files/slide-$idx.jpg","sizeBytes":1000,"mimeType":"image/jpeg"}"""
        }
        val multiReadyJob =
            """{"id":"3333333333333333","state":"ready","step":"Ready","progress":{"percent":100},"provider":"instagram","createdAt":"2026-11-28T00:00:00Z","updatedAt":"2026-11-28T00:00:05Z","result":{"downloadPath":"/api/jobs/3333333333333333/download","filename":"slide-1.jpg","sizeBytes":5000,"mimeType":"image/jpeg","isArchive":false,"expiresAt":"2026-11-28T00:30:00Z","files":[$multiFilesJson]}}"""

        server.enqueue(MockResponse().setResponseCode(202).setBody(multiReadyJob))

        val inFlight = AtomicInteger(0)
        val peakInFlight = AtomicInteger(0)
        val progressEvents = CopyOnWriteArrayList<PipelineProgress>()

        val client = SeraApiClient(sleeper = {}, streamGraceMs = 200L, pollIntervalMs = 10L)
        val pipeline = DownloadPipeline(
            apiClient = client,
            fileSaver = DeviceFileSaver { _, _, filename, mimeType, expectedSize, onProgress ->
                val current = inFlight.incrementAndGet()
                peakInFlight.accumulateAndGet(current, ::maxOf)
                try {
                    val delayMs = if (filename == "slide-1.jpg") 120L else 40L
                    delay(delayMs / 2)
                    onProgress(TransferProgress(percent = 50, bytesRead = 500L, totalBytes = expectedSize ?: 1000L, speedBytesPerSecond = 10_000.0))
                    delay(delayMs / 2)
                    onProgress(TransferProgress(percent = 100, bytesRead = 1000L, totalBytes = expectedSize ?: 1000L, speedBytesPerSecond = 10_000.0))
                    SavedMediaFile("content://downloads/$filename", filename, mimeType, 1000L)
                } finally {
                    inFlight.decrementAndGet()
                }
            },
        )

        val task = DownloadTaskRecord(
            id = "task-carousel",
            sourceUrl = "https://instagram.com/p/abc",
            serverUrl = baseUrl,
            title = "Gallery",
            infoId = "info-carousel",
            optionIds = listOf("o1", "o2", "o3", "o4", "o5"),
            packaging = PackagingMode.INDIVIDUAL,
        )

        val result = pipeline.execute(task) { progressEvents.add(it) }
        assertTrue(result is PipelineResult.Completed)
        val completed = result as PipelineResult.Completed
        assertEquals(
            listOf("slide-1.jpg", "slide-2.jpg", "slide-3.jpg", "slide-4.jpg", "slide-5.jpg"),
            completed.files.map { it.filename },
        )
        assertEquals("slide-1.jpg", completed.primaryFile.filename)
        assertTrue("Expected concurrent downloads > 1, got ${peakInFlight.get()}", peakInFlight.get() > 1)
        assertTrue("Expected max concurrency <= 3, got ${peakInFlight.get()}", peakInFlight.get() <= 3)
        assertEquals(100, progressEvents.last().percent)

        val recoveredFilesJson = (1..3).joinToString(",") { idx ->
            """{"name":"rec-$idx.jpg","downloadPath":"/api/jobs/4444444444444444/files/rec-$idx.jpg","sizeBytes":1000,"mimeType":"image/jpeg"}"""
        }
        val firstJob =
            """{"id":"4444444444444444","state":"ready","step":"Ready","progress":{"percent":100},"provider":"instagram","createdAt":"2026-11-28T00:00:00Z","updatedAt":"2026-11-28T00:00:05Z","result":{"downloadPath":"/api/jobs/4444444444444444/download","filename":"rec-1.jpg","sizeBytes":3000,"mimeType":"image/jpeg","isArchive":false,"expiresAt":"2026-11-28T00:30:00Z","files":[$recoveredFilesJson]}}"""
        val secondFilesJson = (1..3).joinToString(",") { idx ->
            """{"name":"rec-$idx.jpg","downloadPath":"/api/jobs/5555555555555555/files/rec-$idx.jpg","sizeBytes":1000,"mimeType":"image/jpeg"}"""
        }
        val secondJob =
            """{"id":"5555555555555555","state":"ready","step":"Ready","progress":{"percent":100},"provider":"instagram","createdAt":"2026-11-28T00:00:00Z","updatedAt":"2026-11-28T00:00:05Z","result":{"downloadPath":"/api/jobs/5555555555555555/download","filename":"rec-1.jpg","sizeBytes":3000,"mimeType":"image/jpeg","isArchive":false,"expiresAt":"2026-11-28T00:30:00Z","files":[$secondFilesJson]}}"""

        server.enqueue(MockResponse().setResponseCode(202).setBody(firstJob))
        server.enqueue(MockResponse().setResponseCode(200).setBody(sampleMediaInfoJson("info-rec", "opt-rec")))
        server.enqueue(MockResponse().setResponseCode(202).setBody(secondJob))

        val expiredOnce = AtomicBoolean(false)
        val firstSaved = CompletableDeferred<Unit>()
        val saveCounts = CopyOnWriteArrayList<String>()
        val recoveryPipeline = DownloadPipeline(
            apiClient = client,
            fileSaver = DeviceFileSaver { _, _, filename, mimeType, _, _ ->
                if (filename == "rec-2.jpg" && expiredOnce.compareAndSet(false, true)) {
                    firstSaved.await()
                    throw DownloadExpiredException("expired mid carousel")
                }
                if (filename == "rec-3.jpg" && !expiredOnce.get()) {
                    firstSaved.await()
                    delay(50L)
                }
                saveCounts.add(filename)
                SavedMediaFile("content://downloads/$filename", filename, mimeType, 1000L)
            },
        )
        val recResult = recoveryPipeline.execute(task.copy(id = "task-rec")) { progress ->
            if ((progress.currentFile ?: 0) >= 2) {
                firstSaved.complete(Unit)
            }
        }
        assertTrue(recResult is PipelineResult.Completed)
        val recCompleted = recResult as PipelineResult.Completed
        assertEquals(listOf("rec-1.jpg", "rec-2.jpg", "rec-3.jpg"), recCompleted.files.map { it.filename })
        assertEquals(1, saveCounts.count { it == "rec-1.jpg" })
    }

    @Test(timeout = 15_000)
    fun pipelineClampsOverlongFilenameAndDeduplicatesOptionIds() = runBlocking {
        server.enqueue(MockResponse().setResponseCode(202).setBody(sampleJobJson("3333333333333333", "queued", 0)))
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .addHeader("Content-Type", "text/event-stream; charset=utf-8")
                .setBody("event: done\ndata: {\"type\":\"done\",\"job\":${sampleReadyJobJson("3333333333333333")}}\n\n"),
        )

        val client = SeraApiClient(sleeper = {}, streamGraceMs = 200L, pollIntervalMs = 10L)
        val pipeline = DownloadPipeline(
            apiClient = client,
            fileSaver = DeviceFileSaver { _, _, filename, mimeType, _, _ ->
                SavedMediaFile("content://downloads/1", filename, mimeType, 1024L)
            },
        )
        val overlongName = "a".repeat(MAX_FILENAME_LENGTH + 40)
        val task = DownloadTaskRecord(
            id = "task-clamp",
            sourceUrl = "https://youtu.be/dQw4w9WgXcQ",
            serverUrl = baseUrl,
            title = "Sample Video",
            providerLabel = "YouTube",
            infoId = "info-clamp",
            optionIds = listOf("opt-1", "opt-1", "opt-2"),
            filename = overlongName,
        )

        val result = pipeline.execute(task)
        assertTrue(result is PipelineResult.Completed)

        val req = server.takeRequest()
        val parsed = SeraJson.decodeFromString(CreateJobRequest.serializer(), req.body.readUtf8())
        assertEquals(MAX_FILENAME_LENGTH, parsed.filename?.length)
        assertEquals(listOf("opt-1", "opt-2"), parsed.optionIds)

        val dupOpt = DownloadOption(
            id = "same-opt",
            itemId = "i1",
            kind = MediaKind.IMAGE,
            container = "jpg",
            label = "Original",
            filesizeBytes = 50L,
            requiresConversion = false,
            recommended = true,
        )
        val dupInfo = MediaInfo(
            id = "info-dup",
            provider = "instagram",
            providerLabel = "Instagram",
            url = "https://www.instagram.com/p/abc/",
            type = MediaInfoType.COLLECTION,
            title = "Dup",
            items = listOf(
                MediaItem(id = "i1", index = 1, kind = MediaKind.IMAGE, options = listOf(dupOpt)),
                MediaItem(id = "i2", index = 2, kind = MediaKind.IMAGE, options = listOf(dupOpt)),
            ),
            expiresIn = 600,
        )
        val resolvedSel = SelectionLogic.resolveSelection(dupInfo, setOf("i1", "i2"), MediaKind.IMAGE, "Original")
        assertEquals(listOf("same-opt"), resolvedSel.optionIds)
        assertEquals(1, resolvedSel.fileCount)
        assertEquals(50L, resolvedSel.totalBytes)
    }

    private fun sampleMediaInfoJson(infoId: String, videoOptionId: String): String {
        return """
            {
              "id": "$infoId",
              "provider": "youtube",
              "providerLabel": "YouTube",
              "url": "https://youtu.be/dQw4w9WgXcQ",
              "type": "single",
              "title": "Sample Video",
              "duration": 180,
              "expiresIn": 1800,
              "items": [
                {
                  "id": "item-1",
                  "index": 1,
                  "kind": "video",
                  "options": [
                    {
                      "id": "$videoOptionId",
                      "itemId": "item-1",
                      "kind": "video",
                      "container": "mp4",
                      "label": "1080p",
                      "filesizeBytes": 12000000,
                      "requiresConversion": false,
                      "recommended": true
                    },
                    {
                      "id": "opt-audio-fresh",
                      "itemId": "item-1",
                      "kind": "audio",
                      "container": "mp3",
                      "label": "MP3 320kbps",
                      "filesizeBytes": 4000000,
                      "requiresConversion": true,
                      "recommended": false
                    }
                  ]
                }
              ]
            }
        """.trimIndent()
    }

    private fun sampleJobJson(id: String, state: String, percent: Int): String {
        return """{"id":"$id","state":"$state","step":"Downloading","progress":{"percent":$percent},"provider":"youtube","createdAt":"2026-11-28T00:00:00Z","updatedAt":"2026-11-28T00:00:01Z"}"""
    }

    private fun sampleReadyJobJson(id: String): String {
        return """{"id":"$id","state":"ready","step":"Ready","progress":{"percent":100},"provider":"youtube","createdAt":"2026-11-28T00:00:00Z","updatedAt":"2026-11-28T00:00:05Z","result":{"downloadPath":"/api/jobs/$id/download","filename":"sample.mp4","sizeBytes":1024,"mimeType":"video/mp4","isArchive":false,"expiresAt":"2026-11-28T00:30:00Z"}}"""
    }
}
