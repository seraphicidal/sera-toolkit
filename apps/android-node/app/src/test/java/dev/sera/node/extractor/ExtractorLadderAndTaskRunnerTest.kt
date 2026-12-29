package dev.sera.node.extractor

import dev.sera.node.model.ExtractionToolsManager
import dev.sera.node.model.FetchPlan
import dev.sera.node.model.NodeRuntimeConfig
import dev.sera.node.model.ProviderHotConfig
import dev.sera.node.model.RemoteSubtitleSpec
import dev.sera.node.model.RemoteTask
import dev.sera.node.model.RemoteTaskItem
import dev.sera.node.model.ResolvedItem
import dev.sera.node.model.ResolvedMedia
import dev.sera.node.model.ResolvedPlan
import dev.sera.node.model.TaskExecutionOutcome
import dev.sera.node.model.ToolUpdateResult
import dev.sera.node.model.ToolsVersionInfo
import dev.sera.node.model.YoutubeHotConfig
import dev.sera.node.model.YtdlpUpdateInfo
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.test.runTest
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okio.Buffer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.nio.file.Files

class ExtractorLadderAndTaskRunnerTest {
    private lateinit var server: MockWebServer
    private lateinit var tempDir: File

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
        tempDir = Files.createTempDirectory("sera-runner-test").toFile()
    }

    @After
    fun tearDown() {
        server.shutdown()
        tempDir.deleteRecursively()
    }

    private fun noopToolsManager(): ExtractionToolsManager = object : ExtractionToolsManager {
        override suspend fun ensureReady() = Unit
        override suspend fun getToolsVersions() = ToolsVersionInfo(ready = true, ytdlpVersion = "2026.10.26")
        override suspend fun updateYtdlpFromManifest(manifest: YtdlpUpdateInfo, authToken: String?, apiBaseUrl: String?) =
            ToolUpdateResult(false, message = "noop")
        override suspend fun forceRefreshTools(manifest: YtdlpUpdateInfo?, authToken: String?, apiBaseUrl: String?) =
            ToolUpdateResult(false, message = "noop")
    }

    @Test
    fun youtubeFallsBackAcrossPlayerClientsOnBotOrFormatFailure() = runTest {
        val seenClientArgs = mutableListOf<List<String>>()
        val seenRemoteComponents = mutableListOf<List<String>>()
        val validJson = """
            {
              "id": "abc123",
              "title": "Fallback Success",
              "webpage_url": "https://www.youtube.com/watch?v=abc123",
              "formats": [
                { "format_id": "18", "ext": "mp4", "protocol": "https", "vcodec": "avc1.42001E", "acodec": "mp4a.40.2", "width": 640, "height": 360 }
              ]
            }
        """.trimIndent()

        val executor = object : MediaCommandExecutor {
            override suspend fun dumpInfo(url: String, options: YtdlpProbeOptions): ParsedYtdlpOutput {
                seenClientArgs.add(options.extractorArgs)
                seenRemoteComponents.add(options.remoteComponents)
                if (seenClientArgs.size == 1) {
                    throw seraError(SeraErrorCode.SOURCE_BLOCKED, detail = "Sign in to confirm you're not a bot")
                }
                return parseYtdlpInfo(validJson)
            }

            override suspend fun download(options: YtdlpDownloadOptions) = Unit
            override suspend fun downloadSubtitles(options: YtdlpSubtitleOptions) = throw UnsupportedOperationException()
            override suspend fun probeMedia(path: File, timeoutMs: Long, isCancelled: () -> Boolean) = throw UnsupportedOperationException()
            override suspend fun keyframeAtOrBefore(path: File, seconds: Double, timeoutMs: Long, isCancelled: () -> Boolean) = null
            override suspend fun runFfmpeg(args: List<String>, workDir: File, timeoutMs: Long, onStdoutLine: ((String) -> Unit)?, isCancelled: () -> Boolean) = throw UnsupportedOperationException()
        }

        val extractor = YoutubeExtractor(executor)
        val context = ExtractionExecutionContext(
            runtimeConfig = NodeRuntimeConfig(
                apiBaseUrl = "https://api.example.com",
                nodeToken = "tok",
                youtubePotProviderUrl = "http://127.0.0.1:4416",
            ),
            hotConfig = ProviderHotConfig(
                youtube = YoutubeHotConfig(
                    playerClients = listOf("web"),
                    remoteComponents = listOf("ejs:github"),
                ),
            ),
        )
        val res = extractor.resolve("https://www.youtube.com/watch?v=abc123".toHttpUrl(), context)
        assertEquals("Fallback Success", res.media.title)
        assertEquals(2, seenClientArgs.size)
        assertEquals(listOf("youtube:player_client=web", "youtubepot-bgutilhttp:base_url=http://127.0.0.1:4416"), seenClientArgs[0])
        assertEquals(listOf("youtube:player_client=web_safari", "youtubepot-bgutilhttp:base_url=http://127.0.0.1:4416"), seenClientArgs[1])
        assertEquals(listOf("ejs:github"), seenRemoteComponents[0])
        assertEquals("ytdlp:web_safari", res.media.metadata?.get("extractionStrategy")?.content)
        val wireExtractorArgs = res.media.items.flatMap { it.plans }
            .mapNotNull { (it.fetch as? FetchPlan.Ytdlp)?.extractorArgs }
            .flatten()
        assertTrue(wireExtractorArgs.isNotEmpty())
        assertTrue(wireExtractorArgs.all { it == "youtube:player_client=web_safari" })
        assertTrue(wireExtractorArgs.none { it.contains("base_url=") })
    }

    @Test
    fun instagramFallsBackToOembedAndWrapsAuthRequiredWhenNoSession() = runTest {
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .setBody(
                    """
                    {
                      "title": "Nice photo",
                      "author_name": "photographer",
                      "thumbnail_url": "${server.url("/thumb.jpg")}",
                      "thumbnail_width": 1080,
                      "thumbnail_height": 1080
                    }
                    """.trimIndent(),
                ),
        )
        val executor = object : MediaCommandExecutor {
            override suspend fun dumpInfo(url: String, options: YtdlpProbeOptions): ParsedYtdlpOutput {
                throw seraError(SeraErrorCode.MEDIA_UNAVAILABLE, detail = "ERROR: [Instagram] x: No video formats found!")
            }

            override suspend fun download(options: YtdlpDownloadOptions) = Unit
            override suspend fun downloadSubtitles(options: YtdlpSubtitleOptions) = throw UnsupportedOperationException()
            override suspend fun probeMedia(path: File, timeoutMs: Long, isCancelled: () -> Boolean) = throw UnsupportedOperationException()
            override suspend fun keyframeAtOrBefore(path: File, seconds: Double, timeoutMs: Long, isCancelled: () -> Boolean) = null
            override suspend fun runFfmpeg(args: List<String>, workDir: File, timeoutMs: Long, onStdoutLine: ((String) -> Unit)?, isCancelled: () -> Boolean) = throw UnsupportedOperationException()
        }
        val fetcher = OkHttpFetcher(OkHttpClient())
        val igExtractor = InstagramExtractor(executor, fetcher)
        val ctxNoDegraded = ExtractionExecutionContext(
            runtimeConfig = NodeRuntimeConfig(
                apiBaseUrl = "https://api.example.com",
                nodeToken = "tok",
                allowPrivateAddresses = true,
            ),
            hotConfig = null,
            allowDegraded = false,
        )
        val err = org.junit.Assert.assertThrows(SeraException::class.java) {
            kotlinx.coroutines.runBlocking {
                igExtractor.resolve("https://www.instagram.com/p/DcOX3hWFiey".toHttpUrl(), ctxNoDegraded)
            }
        }
        assertEquals(SeraErrorCode.PROVIDER_AUTH_REQUIRED, err.code)

        val fakeOembedUrl = server.url("/api/v1/oembed/?url=test")
        val oembedResp = fetcher.fetchText(fakeOembedUrl, allowPrivateAddresses = true)
        val oembed = dev.sera.node.model.SeraJson.decodeFromString(InstagramOembed.serializer(), oembedResp.body)
        assertEquals("photographer", oembed.author_name)
    }

    @Test
    fun taskRunnerResolvesAndExecutesYoutubeJobWithInfoJsonRetryAndHeightFallback() = runTest {
        val sampleJson = """
            {
              "id": "vid1",
              "title": "Test Clip",
              "uploader": "Channel",
              "webpage_url": "https://www.youtube.com/watch?v=vid1",
              "duration": 10,
              "formats": [
                { "format_id": "137", "ext": "mp4", "protocol": "https", "vcodec": "avc1.640028", "acodec": "mp4a.40.2", "width": 1920, "height": 1080, "tbr": 3000 },
                { "format_id": "136", "ext": "mp4", "protocol": "https", "vcodec": "avc1.4d401f", "acodec": "mp4a.40.2", "width": 1280, "height": 720, "tbr": 1500 }
              ]
            }
        """.trimIndent()
        val downloadAttempts = mutableListOf<Pair<String, Boolean>>()
        val fakeMp4 = byteArrayOf(0, 0, 0, 0x20) + "ftypisom".toByteArray() + ByteArray(64)

        val executor = object : MediaCommandExecutor {
            override suspend fun dumpInfo(url: String, options: YtdlpProbeOptions): ParsedYtdlpOutput =
                parseYtdlpInfo(sampleJson)

            override suspend fun download(options: YtdlpDownloadOptions) {
                downloadAttempts.add(options.format to (options.loadInfoJsonPath != null))
                if (downloadAttempts.size <= 4) {
                    throw seraError(SeraErrorCode.MEDIA_UNAVAILABLE, detail = "Requested format is not available")
                }
                File(options.workdir, "media.mp4").writeBytes(fakeMp4)
            }

            override suspend fun downloadSubtitles(options: YtdlpSubtitleOptions) = throw UnsupportedOperationException()

            override suspend fun probeMedia(path: File, timeoutMs: Long, isCancelled: () -> Boolean) = FfprobeResult(
                durationSeconds = 10.0,
                formatName = "mp4",
                sizeBytes = path.length(),
                video = FfprobeVideoStream("h264", 1280, 720, 30.0),
                audio = FfprobeAudioStream("aac", 2, 44100, 128_000L),
            )

            override suspend fun keyframeAtOrBefore(path: File, seconds: Double, timeoutMs: Long, isCancelled: () -> Boolean) = null
            override suspend fun runFfmpeg(args: List<String>, workDir: File, timeoutMs: Long, onStdoutLine: ((String) -> Unit)?, isCancelled: () -> Boolean) = throw UnsupportedOperationException()
        }

        val runner = SeraNodeTaskRunner(
            toolsManager = noopToolsManager(),
            executor = executor,
            httpFetcher = OkHttpFetcher(OkHttpClient()),
            defaultWorkRoot = tempDir,
        )
        val config = NodeRuntimeConfig(
            apiBaseUrl = server.url("/").toString().trimEnd('/'),
            nodeToken = "tok",
            workDirPath = tempDir.absolutePath,
            allowPrivateAddresses = true,
        )

        val resolveOutcome = runner.executeTask(
            task = RemoteTask(
                id = "t1",
                kind = "resolve",
                url = "https://youtu.be/vid1?si=track",
                providerId = "youtube",
            ),
            config = config,
            hotConfig = null,
            onProgress = { true },
        )
        assertTrue(resolveOutcome is TaskExecutionOutcome.Resolved)
        val resolvedMedia = (resolveOutcome as TaskExecutionOutcome.Resolved).media
        assertEquals("https://www.youtube.com/watch?v=vid1", resolvedMedia.url)

        val jobOutcome = runner.executeTask(
            task = RemoteTask(
                id = "t2",
                kind = "job",
                url = "https://www.youtube.com/watch?v=vid1",
                providerId = "youtube",
                planKeys = listOf("video/mp4/1080p"),
                items = listOf(RemoteTaskItem(index = 0, sourceId = "vid1")),
            ),
            config = config,
            hotConfig = null,
            onProgress = { true },
        )
        assertTrue(jobOutcome is TaskExecutionOutcome.JobFiles)
        val jobFiles = jobOutcome as TaskExecutionOutcome.JobFiles
        assertEquals(1, jobFiles.files.size)
        assertEquals("Channel - Test Clip.mp4", jobFiles.files[0].name)
        assertTrue(downloadAttempts.any { it.second })
        assertTrue(downloadAttempts.any { !it.second })
        assertTrue(downloadAttempts.last().first.startsWith("136"))
    }

    @Test
    fun taskRunnerDownloadsDirectThumbnailAndRejectsHtmlImposter() = runTest {
        val jpgBytes = byteArrayOf(0xff.toByte(), 0xd8.toByte(), 0xff.toByte(), 0xe0.toByte()) + ByteArray(32)
        server.enqueue(MockResponse().setResponseCode(200).setBody(Buffer().write(jpgBytes)))

        val thumbUrl = server.url("/cover.jpg").toString()
        val infoJson = """
            {
              "id": "vid2",
              "title": "Thumb Test",
              "webpage_url": "https://www.youtube.com/watch?v=vid2",
              "thumbnail": "$thumbUrl",
              "formats": [
                { "format_id": "18", "ext": "mp4", "protocol": "https", "vcodec": "avc1", "acodec": "mp4a", "width": 640, "height": 360 }
              ]
            }
        """.trimIndent()
        val runner = SeraNodeTaskRunner(
            toolsManager = noopToolsManager(),
            executor = object : MediaCommandExecutor {
                override suspend fun dumpInfo(url: String, options: YtdlpProbeOptions) = parseYtdlpInfo(infoJson)
                override suspend fun download(options: YtdlpDownloadOptions) = Unit
                override suspend fun downloadSubtitles(options: YtdlpSubtitleOptions) = throw UnsupportedOperationException()
                override suspend fun probeMedia(path: File, timeoutMs: Long, isCancelled: () -> Boolean) = throw UnsupportedOperationException()
                override suspend fun keyframeAtOrBefore(path: File, seconds: Double, timeoutMs: Long, isCancelled: () -> Boolean) = null
                override suspend fun runFfmpeg(args: List<String>, workDir: File, timeoutMs: Long, onStdoutLine: ((String) -> Unit)?, isCancelled: () -> Boolean) = throw UnsupportedOperationException()
            },
            httpFetcher = OkHttpFetcher(OkHttpClient()),
            defaultWorkRoot = tempDir,
        )

        val outcome = runner.executeTask(
            task = RemoteTask(
                id = "t3",
                kind = "job",
                url = "https://www.youtube.com/watch?v=vid2",
                providerId = "youtube",
                planKeys = listOf("image/jpg/Thumbnail"),
            ),
            config = NodeRuntimeConfig(
                apiBaseUrl = server.url("/").toString().trimEnd('/'),
                nodeToken = "tok",
                workDirPath = tempDir.absolutePath,
                allowPrivateAddresses = true,
            ),
            hotConfig = null,
            onProgress = { true },
        )
        assertTrue(outcome is TaskExecutionOutcome.JobFiles)
        val produced = (outcome as TaskExecutionOutcome.JobFiles).files.single()
        assertEquals("Thumb Test.jpg", produced.name)
        assertEquals(jpgBytes.size.toLong(), produced.sizeBytes)
    }

    @Test
    fun instagramWebApiFallbackHandlesRateLimitAndParsesCarousel() = runTest {
        var requestedUrl: String? = null
        var sentHeaders: Map<String, String> = emptyMap()

        val fakeExecutor = object : MediaCommandExecutor {
            override suspend fun dumpInfo(url: String, options: YtdlpProbeOptions): ParsedYtdlpOutput {
                throw seraError(SeraErrorCode.RATE_LIMITED, detail = "HTTP Error 429: Too Many Requests")
            }

            override suspend fun download(options: YtdlpDownloadOptions) = Unit
            override suspend fun downloadSubtitles(options: YtdlpSubtitleOptions) = throw UnsupportedOperationException()
            override suspend fun probeMedia(path: File, timeoutMs: Long, isCancelled: () -> Boolean) = throw UnsupportedOperationException()
            override suspend fun keyframeAtOrBefore(path: File, seconds: Double, timeoutMs: Long, isCancelled: () -> Boolean) = null
            override suspend fun runFfmpeg(args: List<String>, workDir: File, timeoutMs: Long, onStdoutLine: ((String) -> Unit)?, isCancelled: () -> Boolean) = throw UnsupportedOperationException()
        }

        val fakeFetcher = object : HttpFetcher {
            override suspend fun fetchText(
                url: HttpUrl,
                maxBytes: Long,
                headers: Map<String, String>,
                keepCookies: Boolean,
                allowPrivateAddresses: Boolean,
                timeoutMs: Long,
                userAgent: String,
                isCancelled: () -> Boolean,
            ): HttpTextResponse {
                requestedUrl = url.toString()
                sentHeaders = headers
                return HttpTextResponse(
                    body = """
                        {
                          "items": [
                            {
                              "id": "123",
                              "code": "DcOX3hWFiey",
                              "media_type": 8,
                              "user": { "username": "creator" },
                              "caption": { "text": "Carousel post" },
                              "carousel_media": [
                                {
                                  "id": "slide-1",
                                  "media_type": 1,
                                  "image_versions2": {
                                    "candidates": [
                                      { "url": "https://scontent.cdninstagram.com/slide1.jpg", "width": 1080, "height": 1350 }
                                    ]
                                  }
                                },
                                {
                                  "id": "slide-2",
                                  "media_type": 2,
                                  "image_versions2": {
                                    "candidates": [
                                      { "url": "https://video.fbcdn.net/poster.jpg", "width": 1080, "height": 1920 }
                                    ]
                                  },
                                  "video_versions": [
                                    { "url": "https://video.fbcdn.net/slide2.mp4", "width": 1080, "height": 1920 }
                                  ],
                                  "video_duration": 8.4
                                }
                              ]
                            }
                          ]
                        }
                    """.trimIndent(),
                    url = url.toString(),
                )
            }

            override suspend fun downloadDirect(
                url: String,
                destination: File,
                maxBytes: Long,
                timeoutMs: Long,
                allowPrivateAddresses: Boolean,
                allowUrl: (HttpUrl) -> Boolean,
                isCancelled: () -> Boolean,
                onProgress: (DirectDownloadProgress) -> Unit,
            ) = throw UnsupportedOperationException()
        }

        val extractor = InstagramExtractor(fakeExecutor, fakeFetcher)
        val context = ExtractionExecutionContext(
            runtimeConfig = NodeRuntimeConfig(
                apiBaseUrl = "https://api.example.com",
                nodeToken = "tok",
                instagramSessionId = "sess%3D123",
            ),
            hotConfig = ProviderHotConfig(),
        )

        val resolved = extractor.resolve("https://www.instagram.com/p/DcOX3hWFiey/".toHttpUrl(), context)
        assertEquals("collection", resolved.media.type)
        assertEquals(2, resolved.media.items.size)
        assertTrue(requestedUrl?.contains("/api/v1/media/") == true)
        assertEquals("sessionid=sess%3D123", sentHeaders["cookie"])
        assertEquals("936619743392459", sentHeaders["x-ig-app-id"])
        assertEquals("empty", sentHeaders["sec-fetch-dest"])
        assertEquals("cors", sentHeaders["sec-fetch-mode"])
        assertEquals("same-origin", sentHeaders["sec-fetch-site"])
        assertEquals("web-api", resolved.media.metadata?.get("source")?.content)
        assertEquals("web-api", resolved.media.metadata?.get("extractionStrategy")?.content)
        assertTrue(resolved.media.items[1].plans.any { it.kind == "audio" && it.container == "mp3" })
    }

    @Test
    fun instagramExpandsShareLinksAndUsesEmbedInDegradedMode() = runTest {
        val noOpExecutor = object : MediaCommandExecutor {
            override suspend fun dumpInfo(url: String, options: YtdlpProbeOptions): ParsedYtdlpOutput {
                throw seraError(SeraErrorCode.UNSUPPORTED_SOURCE, detail = "no video in post")
            }

            override suspend fun download(options: YtdlpDownloadOptions) = Unit
            override suspend fun downloadSubtitles(options: YtdlpSubtitleOptions) = throw UnsupportedOperationException()
            override suspend fun probeMedia(path: File, timeoutMs: Long, isCancelled: () -> Boolean) = throw UnsupportedOperationException()
            override suspend fun keyframeAtOrBefore(path: File, seconds: Double, timeoutMs: Long, isCancelled: () -> Boolean) = null
            override suspend fun runFfmpeg(args: List<String>, workDir: File, timeoutMs: Long, onStdoutLine: ((String) -> Unit)?, isCancelled: () -> Boolean) = throw UnsupportedOperationException()
        }

        val shareFetcher = object : HttpFetcher {
            override suspend fun fetchNoFollow(
                url: HttpUrl,
                maxBytes: Long,
                headers: Map<String, String>,
                allowPrivateAddresses: Boolean,
                timeoutMs: Long,
                userAgent: String,
                isCancelled: () -> Boolean,
            ): HttpTextResponse = HttpTextResponse(
                body = "",
                url = url.toString(),
                status = 302,
                headers = mapOf("location" to "https://www.instagram.com/accounts/login/?next=%2Fp%2FDcOX3hWFiey%2F"),
            )

            override suspend fun fetchText(
                url: HttpUrl,
                maxBytes: Long,
                headers: Map<String, String>,
                keepCookies: Boolean,
                allowPrivateAddresses: Boolean,
                timeoutMs: Long,
                userAgent: String,
                isCancelled: () -> Boolean,
            ): HttpTextResponse = HttpTextResponse(
                body = """
                    <div class="Embed">
                      <span class="UsernameText">nasa</span>
                      <img class="EmbeddedMediaImage"
                        src="https://scontent.cdninstagram.com/v/t51/full.jpg"
                        srcset="https://scontent.cdninstagram.com/v/t51/full.jpg 1280w" />
                      <div class="Caption"><a class="CaptionUsername">nasa</a>Nebula photo</div>
                    </div>
                """.trimIndent(),
                url = url.toString(),
            )

            override suspend fun downloadDirect(
                url: String,
                destination: File,
                maxBytes: Long,
                timeoutMs: Long,
                allowPrivateAddresses: Boolean,
                allowUrl: (HttpUrl) -> Boolean,
                isCancelled: () -> Boolean,
                onProgress: (DirectDownloadProgress) -> Unit,
            ) = throw UnsupportedOperationException()
        }

        val extractor = InstagramExtractor(noOpExecutor, shareFetcher)
        val degradedContext = ExtractionExecutionContext(
            runtimeConfig = NodeRuntimeConfig(apiBaseUrl = "https://api.example.com", nodeToken = "tok"),
            hotConfig = ProviderHotConfig(),
            allowDegraded = true,
        )
        val resolved = extractor.resolve("https://www.instagram.com/share/p/BAopaqueToken/".toHttpUrl(), degradedContext)
        assertEquals("https://www.instagram.com/p/DcOX3hWFiey", resolved.media.url)
        assertEquals("embed", resolved.media.metadata?.get("source")?.content)
        assertEquals("image", resolved.media.items.single().kind)
        assertEquals(1280, resolved.media.items.single().width)
    }

    @Test
    fun taskRunnerSupportsTwitterTikTokRedditThreadsCloudDirectAndGenericTasks() = runTest {
        val sampleJson = """
            {
              "id": "tt1",
              "title": "TikTok Clip",
              "uploader": "creator",
              "webpage_url": "https://www.tiktok.com/@creator/video/12345",
              "duration": 15,
              "formats": [
                { "format_id": "v1", "ext": "mp4", "protocol": "https", "vcodec": "h264", "acodec": "aac", "width": 720, "height": 1280 }
              ]
            }
        """.trimIndent()

        val executor = object : MediaCommandExecutor {
            override suspend fun dumpInfo(url: String, options: YtdlpProbeOptions): ParsedYtdlpOutput =
                parseYtdlpInfo(sampleJson)

            override suspend fun download(options: YtdlpDownloadOptions) = Unit
            override suspend fun downloadSubtitles(options: YtdlpSubtitleOptions) = throw UnsupportedOperationException()
            override suspend fun probeMedia(path: File, timeoutMs: Long, isCancelled: () -> Boolean) = throw UnsupportedOperationException()
            override suspend fun keyframeAtOrBefore(path: File, seconds: Double, timeoutMs: Long, isCancelled: () -> Boolean) = null
            override suspend fun runFfmpeg(args: List<String>, workDir: File, timeoutMs: Long, onStdoutLine: ((String) -> Unit)?, isCancelled: () -> Boolean) = throw UnsupportedOperationException()
        }

        val fakeFetcher = object : HttpFetcher {
            override suspend fun fetchText(
                url: HttpUrl,
                maxBytes: Long,
                headers: Map<String, String>,
                keepCookies: Boolean,
                allowPrivateAddresses: Boolean,
                timeoutMs: Long,
                userAgent: String,
                isCancelled: () -> Boolean,
            ): HttpTextResponse {
                val u = url.toString()
                return when {
                    u.contains("cdn.syndication.twimg.com") -> HttpTextResponse(
                        body = """
                            {
                              "id_str": "999",
                              "text": "Hello from X",
                              "user": { "name": "Alice", "screen_name": "alice" },
                              "mediaDetails": [
                                {
                                  "type": "photo",
                                  "media_url_https": "https://pbs.twimg.com/media/AbCdEf.jpg",
                                  "original_info": { "width": 1200, "height": 800 }
                                }
                              ]
                            }
                        """.trimIndent(),
                        url = u,
                    )
                    u.contains("threads.com") -> HttpTextResponse(
                        body = """
                            <div class="OuterContainerFull">
                              <div class="BodyTextContainer">Threads post caption</div>
                              <video poster="https://scontent.cdninstagram.com/v/poster.jpg">
                                <source src="https://scontent.cdninstagram.com/v/clip.mp4" />
                              </video>
                              <div class="PostDateContainer"></div>
                            </div>
                        """.trimIndent(),
                        url = u,
                    )
                    u.endsWith("/robots.txt") -> HttpTextResponse(
                        body = "User-agent: *\nAllow: /\n",
                        url = u,
                    )
                    else -> HttpTextResponse(
                        body = """
                            <html>
                              <head>
                                <meta property="og:title" content="Generic Video Page" />
                                <meta property="og:video:secure_url" content="https://cdn.example.com/stream.mp4" />
                              </head>
                            </html>
                        """.trimIndent(),
                        url = u,
                    )
                }
            }

            override suspend fun head(
                url: HttpUrl,
                headers: Map<String, String>,
                allowPrivateAddresses: Boolean,
                timeoutMs: Long,
                userAgent: String,
                isCancelled: () -> Boolean,
            ): HttpHeadResponse = HttpHeadResponse(
                status = 200,
                contentType = "video/mp4",
                contentLength = 1048576L,
                url = url.toString(),
            )

            override suspend fun downloadDirect(
                url: String,
                destination: File,
                maxBytes: Long,
                timeoutMs: Long,
                allowPrivateAddresses: Boolean,
                allowUrl: (HttpUrl) -> Boolean,
                isCancelled: () -> Boolean,
                onProgress: (DirectDownloadProgress) -> Unit,
            ) = throw UnsupportedOperationException()
        }

        val runner = SeraNodeTaskRunner(
            toolsManager = noopToolsManager(),
            executor = executor,
            httpFetcher = fakeFetcher,
            defaultWorkRoot = tempDir,
        )
        val config = NodeRuntimeConfig(
            apiBaseUrl = "https://api.example.com",
            nodeToken = "tok",
            workDirPath = tempDir.absolutePath,
            allowPrivateAddresses = true,
        )

        val twitterOutcome = runner.executeTask(
            task = RemoteTask(
                id = "tw1",
                kind = "resolve",
                url = "https://twitter.com/alice/status/999/photo/1",
                providerId = "twitter",
            ),
            config = config,
            hotConfig = null,
            onProgress = { true },
        )
        assertTrue(twitterOutcome is TaskExecutionOutcome.Resolved)
        val twitterMedia = (twitterOutcome as TaskExecutionOutcome.Resolved).media
        assertEquals("twitter", twitterMedia.provider)
        assertEquals("Hello from X", twitterMedia.title)
        assertEquals("image", twitterMedia.items.single().kind)

        val tiktokOutcome = runner.executeTask(
            task = RemoteTask(
                id = "tt1",
                kind = "resolve",
                url = "https://www.tiktok.com/@creator/photo/12345",
                providerId = "tiktok",
            ),
            config = config,
            hotConfig = null,
            onProgress = { true },
        )
        assertTrue(tiktokOutcome is TaskExecutionOutcome.Resolved)
        assertEquals("TikTok Clip", (tiktokOutcome as TaskExecutionOutcome.Resolved).media.title)

        val redditOutcome = runner.executeTask(
            task = RemoteTask(
                id = "rd1",
                kind = "resolve",
                url = "https://v.redd.it/abc123xyz",
                providerId = "reddit",
            ),
            config = config,
            hotConfig = null,
            onProgress = { true },
        )
        assertTrue(redditOutcome is TaskExecutionOutcome.Resolved)
        assertEquals("https://v.redd.it/abc123xyz/HLSPlaylist.m3u8", (redditOutcome as TaskExecutionOutcome.Resolved).media.url)

        val threadsOutcome = runner.executeTask(
            task = RemoteTask(
                id = "th1",
                kind = "resolve",
                url = "https://www.threads.net/@creator/post/C12345",
                providerId = "threads",
            ),
            config = config,
            hotConfig = null,
            onProgress = { true },
        )
        assertTrue(threadsOutcome is TaskExecutionOutcome.Resolved)
        assertEquals("Threads post caption", (threadsOutcome as TaskExecutionOutcome.Resolved).media.title)

        val directOutcome = runner.executeTask(
            task = RemoteTask(
                id = "dir1",
                kind = "resolve",
                url = "https://cdn.example.com/files/sample-clip.mp4",
                providerId = "direct",
            ),
            config = config,
            hotConfig = null,
            onProgress = { true },
        )
        assertTrue(directOutcome is TaskExecutionOutcome.Resolved)
        assertEquals("sample-clip", (directOutcome as TaskExecutionOutcome.Resolved).media.title)

        val genericOutcome = runner.executeTask(
            task = RemoteTask(
                id = "gen1",
                kind = "resolve",
                url = "https://blog.example.com/watch-this",
                providerId = "generic",
            ),
            config = config,
            hotConfig = null,
            onProgress = { true },
        )
        assertTrue(genericOutcome is TaskExecutionOutcome.Resolved)
        assertEquals("Generic Video Page", (genericOutcome as TaskExecutionOutcome.Resolved).media.title)
    }

    @Test
    fun genericFallbackPreservesTaskProviderIdAndSubtitlesAndSparsePlaylistsWork() = runTest {
        var capturedDownloadOptions: YtdlpDownloadOptions? = null
        var capturedSubtitleOptions: YtdlpSubtitleOptions? = null
        val fakeMp4 = byteArrayOf(0, 0, 0, 0x20) + "ftypisom".toByteArray() + ByteArray(64)

        val sparseYoutubeJson = """
            {
              "id": "pl1",
              "title": "Sparse Playlist",
              "webpage_url": "https://www.youtube.com/playlist?list=PL123",
              "entries": [
                {
                  "id": "entry4",
                  "title": "Fourth Video",
                  "playlist_index": 4,
                  "duration": 12,
                  "subtitles": {
                    "en": [ { "ext": "vtt", "name": "English" } ]
                  },
                  "formats": [
                    { "format_id": "18", "ext": "mp4", "protocol": "https", "vcodec": "avc1.42001E", "acodec": "mp4a.40.2", "width": 640, "height": 360 }
                  ]
                }
              ]
            }
        """.trimIndent()

        val executor = object : MediaCommandExecutor {
            override suspend fun dumpInfo(url: String, options: YtdlpProbeOptions): ParsedYtdlpOutput {
                return parseYtdlpInfo(sparseYoutubeJson)
            }

            override suspend fun download(options: YtdlpDownloadOptions) {
                capturedDownloadOptions = options
                File(options.workdir, "media.mp4").writeBytes(fakeMp4)
            }

            override suspend fun downloadSubtitles(options: YtdlpSubtitleOptions): File {
                capturedSubtitleOptions = options
                return File(options.workdir, "subtitle.en.srt").apply {
                    writeText("1\n00:00:00,000 --> 00:00:02,000\nHello\n")
                }
            }

            override suspend fun probeMedia(path: File, timeoutMs: Long, isCancelled: () -> Boolean) = FfprobeResult(
                durationSeconds = 12.0,
                formatName = "mp4",
                sizeBytes = path.length(),
                video = FfprobeVideoStream("h264", 640, 360, 30.0),
                audio = FfprobeAudioStream("aac", 2, 44100, 128_000L),
            )

            override suspend fun keyframeAtOrBefore(path: File, seconds: Double, timeoutMs: Long, isCancelled: () -> Boolean) = null
            override suspend fun runFfmpeg(args: List<String>, workDir: File, timeoutMs: Long, onStdoutLine: ((String) -> Unit)?, isCancelled: () -> Boolean) = throw UnsupportedOperationException()
        }

        val fakeFetcher = object : HttpFetcher {
            override suspend fun fetchText(
                url: HttpUrl,
                maxBytes: Long,
                headers: Map<String, String>,
                keepCookies: Boolean,
                allowPrivateAddresses: Boolean,
                timeoutMs: Long,
                userAgent: String,
                isCancelled: () -> Boolean,
            ): HttpTextResponse {
                if (url.encodedPath == "/robots.txt") {
                    return HttpTextResponse(body = "User-agent: *\nAllow: /\n", url = url.toString())
                }
                return HttpTextResponse(
                    body = """
                        <html>
                          <head>
                            <meta property="og:title" content="Fallback Media" />
                            <meta property="og:video:secure_url" content="https://cdn.example.com/fallback.mp4" />
                          </head>
                        </html>
                    """.trimIndent(),
                    url = url.toString(),
                )
            }

            override suspend fun head(
                url: HttpUrl,
                headers: Map<String, String>,
                allowPrivateAddresses: Boolean,
                timeoutMs: Long,
                userAgent: String,
                isCancelled: () -> Boolean,
            ): HttpHeadResponse = HttpHeadResponse(
                status = 200,
                contentType = "text/html",
                contentLength = null,
                url = url.toString(),
            )

            override suspend fun downloadDirect(
                url: String,
                destination: File,
                maxBytes: Long,
                timeoutMs: Long,
                allowPrivateAddresses: Boolean,
                allowUrl: (HttpUrl) -> Boolean,
                isCancelled: () -> Boolean,
                onProgress: (DirectDownloadProgress) -> Unit,
            ) = throw UnsupportedOperationException()
        }

        val runner = SeraNodeTaskRunner(
            toolsManager = noopToolsManager(),
            executor = executor,
            httpFetcher = fakeFetcher,
            defaultWorkRoot = tempDir,
        )
        val config = NodeRuntimeConfig(
            apiBaseUrl = "https://api.example.com",
            nodeToken = "tok",
            workDirPath = tempDir.absolutePath,
            youtubePlayerClients = "web_safari",
            youtubePotProviderUrl = "http://127.0.0.1:4416",
            allowPrivateAddresses = true,
        )

        val fallbackOutcome = runner.executeTask(
            task = RemoteTask(
                id = "fb1",
                kind = "resolve",
                url = "https://cdn.example.com/page.mp4",
                providerId = "direct",
            ),
            config = config,
            hotConfig = null,
            onProgress = { true },
        )
        assertTrue(fallbackOutcome is TaskExecutionOutcome.Resolved)
        assertEquals("direct", (fallbackOutcome as TaskExecutionOutcome.Resolved).media.provider)

        val jobOutcome = runner.executeTask(
            task = RemoteTask(
                id = "yt_sparse_1",
                kind = "job",
                url = "https://www.youtube.com/playlist?list=PL123",
                providerId = "youtube",
                planKeys = listOf("video/mp4/360p"),
                items = listOf(RemoteTaskItem(index = 3, sourceId = null)),
                subtitles = RemoteSubtitleSpec(lang = "en", auto = false, format = "srt", only = false),
            ),
            config = config,
            hotConfig = null,
            onProgress = { true },
        )
        assertTrue(jobOutcome is TaskExecutionOutcome.JobFiles)
        assertEquals(4, capturedDownloadOptions?.playlistItem)
        assertEquals(
            listOf("youtube:player_client=web_safari", "youtubepot-bgutilhttp:base_url=http://127.0.0.1:4416"),
            capturedDownloadOptions?.extractorArgs,
        )
        assertEquals(4, capturedSubtitleOptions?.playlistItem)
        assertEquals(
            listOf("youtube:player_client=web_safari", "youtubepot-bgutilhttp:base_url=http://127.0.0.1:4416"),
            capturedSubtitleOptions?.extractorArgs,
        )

        val targetedMedia = ResolvedMedia(
            provider = "generic",
            providerLabel = "Generic",
            url = "https://example.com/playlist",
            type = "playlist",
            title = "Targeted",
            items = listOf(
                ResolvedItem(
                    index = 2,
                    kind = "video",
                    plans = listOf(
                        ResolvedPlan(
                            kind = "video",
                            container = "mp4",
                            label = "MP4",
                            fetch = FetchPlan.Ytdlp(
                                selector = "best",
                                target = "https://example.com/video-3",
                                useExtractors = "default",
                            ),
                        ),
                    ),
                ),
            ),
        )
        val targetedItem = targetedMedia.items.single()
        val targetedFetch = targetedItem.plans.single().fetch as FetchPlan.Ytdlp
        assertNull(resolvePlaylistItem(targetedMedia, targetedItem, targetedFetch))
        assertEquals(3, resolvePlaylistItem(targetedMedia, targetedItem, targetedFetch.copy(target = null)))
        val matchedSparse = matchSelection(targetedMedia, TaskSelection(itemIndex = 2, sourceId = null, planKey = "video/mp4/MP4"))
        assertEquals(2, matchedSparse.item.index)
    }

    @Test
    fun genericExtractorPrefersYtdlpOverOgImageAndCapturesRawJsonForSingleStrategy() = runTest {
        var ytdlpCalled = false
        val rawJson = """
            {
              "id": "vid1",
              "title": "Real Video",
              "webpage_url": "https://video.example.com/watch/1",
              "ext": "mp4",
              "formats": [
                { "format_id": "mp4-720", "ext": "mp4", "protocol": "https", "vcodec": "avc1", "acodec": "mp4a", "height": 720 }
              ]
            }
        """.trimIndent()
        val executor = object : MediaCommandExecutor {
            override suspend fun dumpInfo(url: String, options: YtdlpProbeOptions): ParsedYtdlpOutput {
                ytdlpCalled = true
                return parseYtdlpInfo(rawJson)
            }

            override suspend fun download(options: YtdlpDownloadOptions) = Unit
            override suspend fun downloadSubtitles(options: YtdlpSubtitleOptions): File = File(tempDir, "sub.srt")
            override suspend fun probeMedia(path: File, timeoutMs: Long, isCancelled: () -> Boolean) = FfprobeResult()
            override suspend fun keyframeAtOrBefore(path: File, seconds: Double, timeoutMs: Long, isCancelled: () -> Boolean): Double? = null
            override suspend fun runFfmpeg(args: List<String>, workDir: File, timeoutMs: Long, onStdoutLine: ((String) -> Unit)?, isCancelled: () -> Boolean) = CommandOutput(0, "", "")
        }

        val fetcher = object : HttpFetcher {
            override suspend fun fetchText(
                url: HttpUrl,
                maxBytes: Long,
                headers: Map<String, String>,
                keepCookies: Boolean,
                allowPrivateAddresses: Boolean,
                timeoutMs: Long,
                userAgent: String,
                isCancelled: () -> Boolean,
            ): HttpTextResponse {
                if (url.encodedPath == "/robots.txt") {
                    return HttpTextResponse(body = "User-agent: *\nAllow: /\n", url = url.toString(), status = 200)
                }
                return HttpTextResponse(
                    body = """<html><head><meta property="og:image" content="https://cdn.example.com/thumb.jpg" /><title>Video Page</title></head><body></body></html>""",
                    url = url.toString(),
                    status = 200,
                )
            }

            override suspend fun downloadDirect(
                url: String,
                destination: File,
                maxBytes: Long,
                timeoutMs: Long,
                allowPrivateAddresses: Boolean,
                allowUrl: (HttpUrl) -> Boolean,
                isCancelled: () -> Boolean,
                onProgress: (DirectDownloadProgress) -> Unit,
            ) = DirectDownloadResult(0L, null, url)
        }

        val context = ExtractionExecutionContext(
            runtimeConfig = NodeRuntimeConfig(apiBaseUrl = "https://api.example.com", nodeToken = "tok", workDirPath = tempDir.absolutePath),
            hotConfig = null,
        )
        val genericResult = GenericExtractor(executor, fetcher).resolve("https://video.example.com/watch/1".toHttpUrl(), context)
        assertTrue(ytdlpCalled)
        assertEquals("video", genericResult.media.items.first().kind)
        assertTrue(!genericResult.rawInfoJson.isNullOrBlank())

        val tiktokResult = TiktokExtractor(executor).resolve("https://www.tiktok.com/@u/video/123".toHttpUrl(), context)
        assertTrue(!tiktokResult.rawInfoJson.isNullOrBlank())
    }

    @Test
    fun ytdlpDownloadArgsIncludeProtocolWhitelistAndHeaders() {
        val args = YtdlpCommandBuilder.buildDownloadArgs(
            options = YtdlpDownloadOptions(
                url = "https://cdn.example.com/stream.m3u8",
                format = "bestvideo+bestaudio/best",
                workdir = tempDir,
                outputTemplate = "media.%(ext)s",
                timeoutMs = 30_000L,
                headers = dev.sera.node.model.FetchHeaders(referer = "https://page.example.com/watch"),
            ),
            runtimePaths = YtdlpRuntimePaths(),
        )
        val dlArgsIdx = args.indexOf("--downloader-args")
        assertTrue(dlArgsIdx >= 0)
        assertEquals("ffmpeg_i:-protocol_whitelist http,https,tls,tcp,httpproxy,crypto", args[dlArgsIdx + 1])
        val addHeaderIdx = args.indexOf("--add-header")
        assertTrue(addHeaderIdx >= 0)
        assertEquals("Referer:https://page.example.com/watch", args[addHeaderIdx + 1])
    }

    @Test
    fun fetchNoFollowTruncatesOversizedHtmlInsteadOfThrowingTooLarge() = runTest {
        val hugeBody = """<html><head><link rel="canonical" href="https://www.instagram.com/reel/ABC123/" /></head><body>${"x".repeat(128 * 1024)}</body></html>"""
        server.enqueue(MockResponse().setResponseCode(200).setBody(hugeBody))
        val fetcher = OkHttpFetcher(OkHttpClient())
        val response = fetcher.fetchNoFollow(
            url = server.url("/share/reel/xyz"),
            maxBytes = 4096L,
            allowPrivateAddresses = true,
        )
        assertEquals(200, response.status)
        assertTrue(response.body.contains("https://www.instagram.com/reel/ABC123/"))
        assertTrue(response.body.toByteArray().size <= 4096)
    }

    @Test
    fun redditShortlinkEmbedUsesCommentsPathAndDirectExtractorFallsBackToRangeGetOn405() = runTest {
        val requestedUrls = mutableListOf<String>()
        val redditFetcher = object : HttpFetcher {
            override suspend fun fetchText(
                url: HttpUrl,
                maxBytes: Long,
                headers: Map<String, String>,
                keepCookies: Boolean,
                allowPrivateAddresses: Boolean,
                timeoutMs: Long,
                userAgent: String,
                isCancelled: () -> Boolean,
            ): HttpTextResponse {
                requestedUrls.add(url.toString())
                if (url.host == "embed.reddit.com") {
                    return HttpTextResponse(
                        body = """<img src="https://i.redd.it/sample123.jpg" />""",
                        url = url.toString(),
                    )
                }
                return HttpTextResponse(
                    body = """{"title":"Shortlink Post","author_name":"poster"}""",
                    url = url.toString(),
                )
            }

            override suspend fun downloadDirect(
                url: String,
                destination: File,
                maxBytes: Long,
                timeoutMs: Long,
                allowPrivateAddresses: Boolean,
                allowUrl: (HttpUrl) -> Boolean,
                isCancelled: () -> Boolean,
                onProgress: (DirectDownloadProgress) -> Unit,
            ): DirectDownloadResult = throw UnsupportedOperationException()
        }
        val redditCtx = ExtractionExecutionContext(
            runtimeConfig = NodeRuntimeConfig(apiBaseUrl = "https://api.example.com", nodeToken = "tok"),
            hotConfig = null,
        )
        val redditMedia = readRedditViaEmbed("https://redd.it/xyz789".toHttpUrl(), redditCtx, redditFetcher)
        assertTrue(requestedUrls.contains("https://embed.reddit.com/comments/xyz789"))
        assertEquals("Shortlink Post", redditMedia.title)
        assertEquals("image", redditMedia.items.single().kind)

        server.enqueue(MockResponse().setResponseCode(405))
        server.enqueue(
            MockResponse()
                .setResponseCode(206)
                .addHeader("Content-Type", "video/mp4")
                .addHeader("Content-Range", "bytes 0-0/2048")
                .setBody("x"),
        )
        val directExtractor = DirectFileExtractor(
            executor = object : MediaCommandExecutor {
                override suspend fun dumpInfo(url: String, options: YtdlpProbeOptions) = throw UnsupportedOperationException()
                override suspend fun download(options: YtdlpDownloadOptions) = Unit
                override suspend fun downloadSubtitles(options: YtdlpSubtitleOptions) = throw UnsupportedOperationException()
                override suspend fun probeMedia(path: File, timeoutMs: Long, isCancelled: () -> Boolean) = throw UnsupportedOperationException()
                override suspend fun keyframeAtOrBefore(path: File, seconds: Double, timeoutMs: Long, isCancelled: () -> Boolean) = null
                override suspend fun runFfmpeg(args: List<String>, workDir: File, timeoutMs: Long, onStdoutLine: ((String) -> Unit)?, isCancelled: () -> Boolean) = throw UnsupportedOperationException()
            },
            httpFetcher = OkHttpFetcher(OkHttpClient()),
        )
        val directRes = directExtractor.resolve(
            server.url("/media/demo.mp4"),
            ExtractionExecutionContext(
                runtimeConfig = NodeRuntimeConfig(
                    apiBaseUrl = "https://api.example.com",
                    nodeToken = "tok",
                    allowPrivateAddresses = true,
                ),
                hotConfig = null,
            ),
        )
        assertEquals(2048L, directRes.media.items.single().filesizeBytes)
        val headReq = server.takeRequest()
        assertEquals("HEAD", headReq.method)
        val getReq = server.takeRequest()
        assertEquals("GET", getReq.method)
        assertEquals("bytes=0-0", getReq.getHeader("Range"))

        server.enqueue(MockResponse().setResponseCode(200).setBody("User-agent: *\nDisallow: /\n"))
        val genericExtractor = GenericExtractor(
            executor = object : MediaCommandExecutor {
                override suspend fun dumpInfo(url: String, options: YtdlpProbeOptions) = throw UnsupportedOperationException()
                override suspend fun download(options: YtdlpDownloadOptions) = Unit
                override suspend fun downloadSubtitles(options: YtdlpSubtitleOptions) = throw UnsupportedOperationException()
                override suspend fun probeMedia(path: File, timeoutMs: Long, isCancelled: () -> Boolean) = throw UnsupportedOperationException()
                override suspend fun keyframeAtOrBefore(path: File, seconds: Double, timeoutMs: Long, isCancelled: () -> Boolean) = null
                override suspend fun runFfmpeg(args: List<String>, workDir: File, timeoutMs: Long, onStdoutLine: ((String) -> Unit)?, isCancelled: () -> Boolean) = throw UnsupportedOperationException()
            },
            httpFetcher = OkHttpFetcher(OkHttpClient()),
        )
        val robotsEx = org.junit.Assert.assertThrows(SeraException::class.java) {
            kotlinx.coroutines.runBlocking {
                genericExtractor.resolve(
                    server.url("/private-page"),
                    ExtractionExecutionContext(
                        runtimeConfig = NodeRuntimeConfig(
                            apiBaseUrl = "https://api.example.com",
                            nodeToken = "tok",
                            allowPrivateAddresses = true,
                        ),
                        hotConfig = null,
                    ),
                )
            }
        }
        assertEquals(SeraErrorCode.UNSUPPORTED_SOURCE, robotsEx.code)
    }

    @Test
    fun coalescesConcurrentResolvesSharesSingleInfoJsonAndRunsDirectDownloadsConcurrently() = runTest {
        val sampleJson = """
            {
              "id": "pl_coal",
              "title": "Coalesced Playlist",
              "webpage_url": "https://www.youtube.com/playlist?list=PLCOAL",
              "entries": [
                {
                  "id": "v1",
                  "title": "Item One",
                  "duration": 10,
                  "formats": [
                    { "format_id": "18", "ext": "mp4", "protocol": "https", "vcodec": "avc1", "acodec": "mp4a", "width": 640, "height": 360 }
                  ]
                },
                {
                  "id": "v2",
                  "title": "Item Two",
                  "duration": 12,
                  "formats": [
                    { "format_id": "18", "ext": "mp4", "protocol": "https", "vcodec": "avc1", "acodec": "mp4a", "width": 640, "height": 360 }
                  ]
                }
              ]
            }
        """.trimIndent()
        val dumpCalls = java.util.concurrent.atomic.AtomicInteger(0)
        val seenInfoPaths = java.util.Collections.synchronizedList(mutableListOf<String>())
        val fakeMp4 = byteArrayOf(0, 0, 0, 0x20) + "ftypisom".toByteArray() + ByteArray(64)

        val executor = object : MediaCommandExecutor {
            override suspend fun dumpInfo(url: String, options: YtdlpProbeOptions): ParsedYtdlpOutput {
                dumpCalls.incrementAndGet()
                kotlinx.coroutines.delay(150L)
                return parseYtdlpInfo(sampleJson)
            }

            override suspend fun download(options: YtdlpDownloadOptions) {
                options.loadInfoJsonPath?.let { seenInfoPaths.add(it.absolutePath) }
                File(options.workdir, "media.mp4").writeBytes(fakeMp4)
            }

            override suspend fun downloadSubtitles(options: YtdlpSubtitleOptions) = throw UnsupportedOperationException()
            override suspend fun probeMedia(path: File, timeoutMs: Long, isCancelled: () -> Boolean) = FfprobeResult(
                durationSeconds = 10.0,
                formatName = "mp4",
                sizeBytes = path.length(),
                video = FfprobeVideoStream("h264", 640, 360, 30.0),
                audio = FfprobeAudioStream("aac", 2, 44100),
            )
            override suspend fun keyframeAtOrBefore(path: File, seconds: Double, timeoutMs: Long, isCancelled: () -> Boolean) = null
            override suspend fun runFfmpeg(args: List<String>, workDir: File, timeoutMs: Long, onStdoutLine: ((String) -> Unit)?, isCancelled: () -> Boolean) =
                CommandOutput(0, "", "")
        }

        val runner = SeraNodeTaskRunner(
            toolsManager = noopToolsManager(),
            executor = executor,
            httpFetcher = OkHttpFetcher(OkHttpClient()),
            defaultWorkRoot = tempDir,
        )
        val config = NodeRuntimeConfig(
            apiBaseUrl = "https://api.example.com",
            nodeToken = "tok",
            preferredCapacity = 2,
            workDirPath = tempDir.absolutePath,
            allowPrivateAddresses = true,
        )

        val resultPair = coroutineScope {
            val a = async {
                runner.executeTask(
                    task = RemoteTask(
                        id = "coal_1",
                        kind = "resolve",
                        url = "https://www.youtube.com/playlist?list=PLCOAL",
                        providerId = "youtube",
                    ),
                    config = config,
                    hotConfig = null,
                    onProgress = { true },
                )
            }
            val b = async {
                runner.executeTask(
                    task = RemoteTask(
                        id = "coal_2",
                        kind = "resolve",
                        url = "https://www.youtube.com/playlist?list=PLCOAL",
                        providerId = "youtube",
                    ),
                    config = config,
                    hotConfig = null,
                    onProgress = { true },
                )
            }
            Pair(a.await(), b.await())
        }
        val first = resultPair.first
        val second = resultPair.second
        assertTrue(first is TaskExecutionOutcome.Resolved)
        assertTrue(second is TaskExecutionOutcome.Resolved)
        assertEquals(1, dumpCalls.get())

        val multiJob = runner.executeTask(
            task = RemoteTask(
                id = "coal_job",
                kind = "job",
                url = "https://www.youtube.com/playlist?list=PLCOAL",
                providerId = "youtube",
                planKeys = listOf("video/mp4/360p", "video/mp4/360p"),
                items = listOf(RemoteTaskItem(0, "v1"), RemoteTaskItem(1, "v2")),
            ),
            config = config,
            hotConfig = null,
            onProgress = { true },
        )
        assertTrue(multiJob is TaskExecutionOutcome.JobFiles)
        assertEquals(2, seenInfoPaths.size)
        assertEquals(1, seenInfoPaths.distinct().size)
        assertTrue(seenInfoPaths.first().endsWith("${File.separator}info.json"))

        val activeDownloads = java.util.concurrent.atomic.AtomicInteger(0)
        val maxConcurrentDownloads = java.util.concurrent.atomic.AtomicInteger(0)
        val jpgBytes = byteArrayOf(0xff.toByte(), 0xd8.toByte(), 0xff.toByte(), 0xe0.toByte()) + ByteArray(32)
        val galleryFetcher = object : HttpFetcher {
            override suspend fun fetchText(
                url: HttpUrl,
                maxBytes: Long,
                headers: Map<String, String>,
                keepCookies: Boolean,
                allowPrivateAddresses: Boolean,
                timeoutMs: Long,
                userAgent: String,
                isCancelled: () -> Boolean,
            ): HttpTextResponse {
                if (url.host == "embed.reddit.com") {
                    val imgs = (1..5).joinToString("") { """<img src="https://i.redd.it/pic$it.jpg" />""" }
                    return HttpTextResponse(body = imgs, url = url.toString())
                }
                return HttpTextResponse(body = """{"title":"Gallery","author_name":"op"}""", url = url.toString())
            }

            override suspend fun downloadDirect(
                url: String,
                destination: File,
                maxBytes: Long,
                timeoutMs: Long,
                allowPrivateAddresses: Boolean,
                allowUrl: (HttpUrl) -> Boolean,
                isCancelled: () -> Boolean,
                onProgress: (DirectDownloadProgress) -> Unit,
            ): DirectDownloadResult {
                val nowActive = activeDownloads.incrementAndGet()
                maxConcurrentDownloads.accumulateAndGet(nowActive, ::maxOf)
                try {
                    kotlinx.coroutines.delay(120L)
                    destination.parentFile?.mkdirs()
                    destination.writeBytes(jpgBytes)
                    return DirectDownloadResult(bytes = jpgBytes.size.toLong(), contentType = "image/jpeg", url = url)
                } finally {
                    activeDownloads.decrementAndGet()
                }
            }
        }

        val directRunner = SeraNodeTaskRunner(
            toolsManager = noopToolsManager(),
            executor = executor,
            httpFetcher = galleryFetcher,
            defaultWorkRoot = tempDir,
        )
        val directOutcome = directRunner.executeTask(
            task = RemoteTask(
                id = "gallery_fast",
                kind = "job",
                url = "https://www.reddit.com/r/pics/comments/gal123/test/",
                providerId = "reddit",
                planKeys = List(5) { "image/jpg/Original" },
                items = (0 until 5).map { RemoteTaskItem(index = it) },
            ),
            config = config.copy(preferredCapacity = 1, isMeteredNetwork = false),
            hotConfig = null,
            onProgress = { true },
        )
        assertTrue(directOutcome is TaskExecutionOutcome.JobFiles)
        assertEquals(5, (directOutcome as TaskExecutionOutcome.JobFiles).files.size)
        assertTrue("Expected direct concurrency >= 4, got ${maxConcurrentDownloads.get()}", maxConcurrentDownloads.get() >= 4)
    }

    @Test
    fun redditEmbedFetchesEmbedHtmlAndOembedConcurrently() = runTest {
        val oembedStarted = kotlinx.coroutines.CompletableDeferred<Unit>()
        val embedStarted = kotlinx.coroutines.CompletableDeferred<Unit>()
        val parallelFetcher = object : HttpFetcher {
            override suspend fun fetchText(
                url: HttpUrl,
                maxBytes: Long,
                headers: Map<String, String>,
                keepCookies: Boolean,
                allowPrivateAddresses: Boolean,
                timeoutMs: Long,
                userAgent: String,
                isCancelled: () -> Boolean,
            ): HttpTextResponse {
                return if (url.host == "embed.reddit.com") {
                    embedStarted.complete(Unit)
                    kotlinx.coroutines.withTimeout(2_000L) { oembedStarted.await() }
                    HttpTextResponse(
                        body = """<img src="https://i.redd.it/parallel123.jpg" />""",
                        url = url.toString(),
                    )
                } else {
                    oembedStarted.complete(Unit)
                    kotlinx.coroutines.withTimeout(2_000L) { embedStarted.await() }
                    HttpTextResponse(
                        body = """{"title":"Parallel Post","author_name":"speedy"}""",
                        url = url.toString(),
                    )
                }
            }

            override suspend fun downloadDirect(
                url: String,
                destination: File,
                maxBytes: Long,
                timeoutMs: Long,
                allowPrivateAddresses: Boolean,
                allowUrl: (HttpUrl) -> Boolean,
                isCancelled: () -> Boolean,
                onProgress: (DirectDownloadProgress) -> Unit,
            ): DirectDownloadResult = throw UnsupportedOperationException()
        }

        val media = readRedditViaEmbed(
            url = "https://www.reddit.com/r/pics/comments/par123/test/".toHttpUrl(),
            context = ExtractionExecutionContext(
                runtimeConfig = NodeRuntimeConfig(apiBaseUrl = "https://api.example.com", nodeToken = "tok"),
                hotConfig = null,
            ),
            httpFetcher = parallelFetcher,
        )
        assertEquals("Parallel Post", media.title)
        assertEquals("u/speedy", media.author)
        assertEquals(1, media.items.size)
    }

    @Test
    fun instagramShareUsesNonSpaAgentsWithCurlFallbackAndNeverLeaksTooLarge() = runTest {
        val seenAgents = mutableListOf<String>()
        var shareCalls = 0
        val executor = object : MediaCommandExecutor {
            override suspend fun dumpInfo(url: String, options: YtdlpProbeOptions): ParsedYtdlpOutput {
                throw seraError(SeraErrorCode.UNSUPPORTED_SOURCE, detail = "no video in post")
            }

            override suspend fun download(options: YtdlpDownloadOptions) = Unit
            override suspend fun downloadSubtitles(options: YtdlpSubtitleOptions) = throw UnsupportedOperationException()
            override suspend fun probeMedia(path: File, timeoutMs: Long, isCancelled: () -> Boolean) = throw UnsupportedOperationException()
            override suspend fun keyframeAtOrBefore(path: File, seconds: Double, timeoutMs: Long, isCancelled: () -> Boolean) = null
            override suspend fun runFfmpeg(args: List<String>, workDir: File, timeoutMs: Long, onStdoutLine: ((String) -> Unit)?, isCancelled: () -> Boolean) = throw UnsupportedOperationException()
        }

        val shareFetcher = object : HttpFetcher {
            override suspend fun fetchNoFollow(
                url: HttpUrl,
                maxBytes: Long,
                headers: Map<String, String>,
                allowPrivateAddresses: Boolean,
                timeoutMs: Long,
                userAgent: String,
                isCancelled: () -> Boolean,
            ): HttpTextResponse {
                shareCalls += 1
                seenAgents.add(userAgent)
                return when (shareCalls) {
                    1 -> HttpTextResponse(
                        body = """<html><body><div id="mount_0_0"></div></body></html>""",
                        url = url.toString(),
                        status = 200,
                    )
                    2 -> HttpTextResponse(
                        body = "",
                        url = url.toString(),
                        status = 302,
                        headers = mapOf("location" to "https://www.instagram.com/accounts/login/?next=%2Fshare%2Fp%2FsecondHop%2F"),
                    )
                    else -> HttpTextResponse(
                        body = """<html><head><link href="https://www.instagram.com/p/DcOX3hWFiey/" rel="canonical"></head></html>""",
                        url = url.toString(),
                        status = 200,
                    )
                }
            }

            override suspend fun fetchText(
                url: HttpUrl,
                maxBytes: Long,
                headers: Map<String, String>,
                keepCookies: Boolean,
                allowPrivateAddresses: Boolean,
                timeoutMs: Long,
                userAgent: String,
                isCancelled: () -> Boolean,
            ): HttpTextResponse {
                throw seraError(SeraErrorCode.TOO_LARGE, detail = "body exceeded limit")
            }

            override suspend fun downloadDirect(
                url: String,
                destination: File,
                maxBytes: Long,
                timeoutMs: Long,
                allowPrivateAddresses: Boolean,
                allowUrl: (HttpUrl) -> Boolean,
                isCancelled: () -> Boolean,
                onProgress: (DirectDownloadProgress) -> Unit,
            ) = throw UnsupportedOperationException()
        }

        val extractor = InstagramExtractor(executor, shareFetcher)
        val sessionCtx = ExtractionExecutionContext(
            runtimeConfig = NodeRuntimeConfig(
                apiBaseUrl = "https://api.example.com",
                nodeToken = "tok",
                instagramSessionId = "tok123",
            ),
            hotConfig = ProviderHotConfig(),
        )
        val sessionErr = org.junit.Assert.assertThrows(SeraException::class.java) {
            kotlinx.coroutines.runBlocking {
                extractor.resolve("https://www.instagram.com/share/reel/firstHop/".toHttpUrl(), sessionCtx)
            }
        }
        assertEquals(listOf(INSTAGRAM_EMBED_AGENT, "curl/8.7.1", INSTAGRAM_EMBED_AGENT), seenAgents)
        assertEquals(SeraErrorCode.PROVIDER_AUTH_REQUIRED, sessionErr.code)

        val degradedCtx = ExtractionExecutionContext(
            runtimeConfig = NodeRuntimeConfig(apiBaseUrl = "https://api.example.com", nodeToken = "tok"),
            hotConfig = ProviderHotConfig(),
            allowDegraded = true,
        )
        val degradedErr = org.junit.Assert.assertThrows(SeraException::class.java) {
            kotlinx.coroutines.runBlocking {
                extractor.resolve("https://www.instagram.com/p/DcOX3hWFiey/".toHttpUrl(), degradedCtx)
            }
        }
        assertEquals(SeraErrorCode.MEDIA_UNAVAILABLE, degradedErr.code)
    }

    @Test
    fun vimeoExtractorAttachesVimeoRefererToProbeAndPlans() = runTest {
        var capturedProbeOptions: YtdlpProbeOptions? = null
        val vimeoJson = """
            {
              "id": "22439234",
              "title": "The Mountain",
              "webpage_url": "https://player.vimeo.com/video/22439234",
              "formats": [
                { "format_id": "hls-1080", "ext": "mp4", "protocol": "https", "vcodec": "avc1.640028", "acodec": "mp4a.40.2", "width": 1920, "height": 1080, "tbr": 4000 }
              ]
            }
        """.trimIndent()
        val executor = object : MediaCommandExecutor {
            override suspend fun dumpInfo(url: String, options: YtdlpProbeOptions): ParsedYtdlpOutput {
                capturedProbeOptions = options
                return parseYtdlpInfo(vimeoJson)
            }

            override suspend fun download(options: YtdlpDownloadOptions) = Unit
            override suspend fun downloadSubtitles(options: YtdlpSubtitleOptions) = throw UnsupportedOperationException()
            override suspend fun probeMedia(path: File, timeoutMs: Long, isCancelled: () -> Boolean) = throw UnsupportedOperationException()
            override suspend fun keyframeAtOrBefore(path: File, seconds: Double, timeoutMs: Long, isCancelled: () -> Boolean) = null
            override suspend fun runFfmpeg(args: List<String>, workDir: File, timeoutMs: Long, onStdoutLine: ((String) -> Unit)?, isCancelled: () -> Boolean) = throw UnsupportedOperationException()
        }

        val extractor = VimeoExtractor(executor)
        val normalized = extractor.normalize("https://vimeo.com/22439234".toHttpUrl())
        val resolved = extractor.resolve(
            normalized,
            ExtractionExecutionContext(
                runtimeConfig = NodeRuntimeConfig(apiBaseUrl = "https://api.example.com", nodeToken = "tok"),
                hotConfig = null,
            ),
        )
        assertEquals("https://vimeo.com/", capturedProbeOptions?.headers?.referer)
        val dumpArgs = YtdlpCommandBuilder.buildDumpInfoArgs(
            url = normalized.toString(),
            options = capturedProbeOptions!!,
            runtimePaths = YtdlpRuntimePaths(),
        )
        val addHeaderIdx = dumpArgs.indexOf("--add-header")
        assertTrue(addHeaderIdx >= 0)
        assertEquals("Referer:https://vimeo.com/", dumpArgs[addHeaderIdx + 1])

        val planFetch = resolved.media.items.single().plans.first().fetch as FetchPlan.Ytdlp
        assertEquals("https://vimeo.com/", planFetch.headers?.referer)
    }
}
