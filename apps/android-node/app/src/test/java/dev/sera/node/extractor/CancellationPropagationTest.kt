package dev.sera.node.extractor

import dev.sera.node.model.ExtractionToolsManager
import dev.sera.node.model.FetchPlan
import dev.sera.node.model.NodeRuntimeConfig
import dev.sera.node.model.ProviderHotConfig
import dev.sera.node.model.RemoteTask
import dev.sera.node.model.ResolvedItem
import dev.sera.node.model.ResolvedMedia
import dev.sera.node.model.ResolvedPlan
import dev.sera.node.model.ToolUpdateResult
import dev.sera.node.model.ToolsVersionInfo
import dev.sera.node.model.YtdlpUpdateInfo
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.test.runTest
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.File
import java.nio.file.Files

class CancellationPropagationTest {

    private val unusedExecutor = object : MediaCommandExecutor {
        override suspend fun dumpInfo(url: String, options: YtdlpProbeOptions): ParsedYtdlpOutput =
            throw AssertionError("dumpInfo must not run after cancellation")

        override suspend fun download(options: YtdlpDownloadOptions) =
            throw AssertionError("download must not run after cancellation")

        override suspend fun downloadSubtitles(options: YtdlpSubtitleOptions): File =
            throw AssertionError("downloadSubtitles must not run after cancellation")

        override suspend fun probeMedia(path: File, timeoutMs: Long, isCancelled: () -> Boolean): FfprobeResult =
            throw AssertionError("probeMedia must not run after cancellation")

        override suspend fun keyframeAtOrBefore(
            path: File,
            seconds: Double,
            timeoutMs: Long,
            isCancelled: () -> Boolean,
        ): Double? = null

        override suspend fun runFfmpeg(
            args: List<String>,
            workDir: File,
            timeoutMs: Long,
            onStdoutLine: ((String) -> Unit)?,
            isCancelled: () -> Boolean,
        ) = throw AssertionError("runFfmpeg must not run after cancellation")
    }

    private fun cancellingFetcher(
        predicate: (HttpUrl) -> Boolean = { true },
        fallbackBody: String = "",
    ): HttpFetcher = object : HttpFetcher {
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
            if (predicate(url)) throw CancellationException("cancelled fetch ${url.host}")
            return HttpTextResponse(body = fallbackBody, url = url.toString())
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
        ): DirectDownloadResult = throw CancellationException("cancelled direct download")
    }

    private val baseContext = ExtractionExecutionContext(
        runtimeConfig = NodeRuntimeConfig(
            apiBaseUrl = "https://api.example.com",
            nodeToken = "tok",
            instagramSessionId = "session123",
        ),
        hotConfig = ProviderHotConfig(),
    )

    private suspend fun assertThrowsCancellation(label: String, block: suspend () -> Unit) {
        try {
            block()
            fail("$label: expected CancellationException but succeeded")
        } catch (_: CancellationException) {
            assertTrue(true)
        } catch (other: Throwable) {
            fail("$label: expected CancellationException but threw ${other.javaClass.name}: ${other.message}")
        }
    }

    @Test
    fun strategyRunnerRethrowsCancellationExceptionWithoutWrapping() = runTest {
        assertThrowsCancellation("runStrategies") {
            runStrategies(
                strategies = listOf(
                    ExtractionStrategy(
                        id = "first",
                        label = "first",
                        run = { throw CancellationException("cancelled strategy") },
                    ),
                    ExtractionStrategy(
                        id = "second",
                        label = "second",
                        run = { throw AssertionError("second strategy must not execute") },
                    ),
                ),
                provider = "test",
            )
        }
    }

    @Test
    fun twitterExtractorRethrowsCancellationFromSyndication() = runTest {
        val extractor = TwitterExtractor(unusedExecutor, cancellingFetcher())
        assertThrowsCancellation("TwitterExtractor.viaSyndication") {
            extractor.resolve("https://x.com/alice/status/1628832338187636740".toHttpUrl(), baseContext)
        }
    }

    @Test
    fun redditEmbedRethrowsCancellationFromOembedFetch() = runTest {
        val fetcher = cancellingFetcher(
            predicate = { it.encodedPath.contains("/oembed") },
            fallbackBody = """<img src="https://i.redd.it/sample.jpg" />""",
        )
        assertThrowsCancellation("readRedditViaEmbed.oembed") {
            readRedditViaEmbed(
                url = "https://www.reddit.com/r/pics/comments/abc123/test/".toHttpUrl(),
                context = baseContext,
                httpFetcher = fetcher,
            )
        }
    }

    @Test
    fun blueskyExtractorRethrowsCancellationFromAtProtocolApi() = runTest {
        val ytdlpFailExecutor = object : MediaCommandExecutor by unusedExecutor {
            override suspend fun dumpInfo(url: String, options: YtdlpProbeOptions): ParsedYtdlpOutput {
                throw seraError(SeraErrorCode.UNSUPPORTED_SOURCE, detail = "no video formats")
            }
        }
        val extractor = BlueskyExtractor(ytdlpFailExecutor, cancellingFetcher())
        assertThrowsCancellation("BlueskyExtractor.resolveImages") {
            extractor.resolve("https://bsky.app/profile/did:plc:abc123/post/3kxyz".toHttpUrl(), baseContext)
        }
    }

    @Test
    fun mastodonExtractorRethrowsCancellationOnUnknownHost() = runTest {
        val extractor = MastodonExtractor(unusedExecutor, cancellingFetcher())
        assertThrowsCancellation("MastodonExtractor.resolveViaApi") {
            extractor.resolve("https://custom.fediverse.example/@alice/123456".toHttpUrl(), baseContext)
        }
    }

    @Test
    fun genericExtractorRethrowsCancellationFromRobotsAndYtdlpFallback() = runTest {
        val robotsCancelExtractor = GenericExtractor(
            unusedExecutor,
            cancellingFetcher(predicate = { it.encodedPath == "/robots.txt" }),
        )
        assertThrowsCancellation("GenericExtractor.assertRobotsAllows") {
            robotsCancelExtractor.resolve("https://example.com/page".toHttpUrl(), baseContext)
        }

        val ytdlpCancelExecutor = object : MediaCommandExecutor by unusedExecutor {
            override suspend fun dumpInfo(url: String, options: YtdlpProbeOptions): ParsedYtdlpOutput {
                throw CancellationException("cancelled ytdlp")
            }
        }
        val htmlOnlyFetcher = object : HttpFetcher {
            override suspend fun fetchText(
                url: HttpUrl,
                maxBytes: Long,
                headers: Map<String, String>,
                keepCookies: Boolean,
                allowPrivateAddresses: Boolean,
                timeoutMs: Long,
                userAgent: String,
                isCancelled: () -> Boolean,
            ): HttpTextResponse = HttpTextResponse(body = "<html><body>no media</body></html>", url = url.toString())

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
        val fallbackCancelExtractor = GenericExtractor(ytdlpCancelExecutor, htmlOnlyFetcher)
        assertThrowsCancellation("GenericExtractor.superResolve") {
            fallbackCancelExtractor.resolve("https://example.com/page".toHttpUrl(), baseContext)
        }
    }

    @Test
    fun instagramExtractorRethrowsCancellationFromSessionAndResolve() = runTest {
        val extractor = InstagramExtractor(unusedExecutor, cancellingFetcher())
        assertThrowsCancellation("InstagramExtractor.viaSession") {
            extractor.resolve("https://www.instagram.com/p/DcOX3hWFiey/".toHttpUrl(), baseContext)
        }
    }

    @Test
    fun taskRunnerRethrowsCancellationDuringProbeAndAudioTagging() = runTest {
        val tempDir = Files.createTempDirectory("sera-cancel-runner-test").toFile()
        try {
            val fakeMp3 = byteArrayOf(0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00) + ByteArray(64)
            val infoJson = """
                {
                  "id": "aud1",
                  "title": "Cancel Tag Test",
                  "webpage_url": "https://www.youtube.com/watch?v=aud1",
                  "thumbnail": "https://i.ytimg.com/vi/aud1/hqdefault.jpg",
                  "formats": [
                    { "format_id": "140", "ext": "m4a", "protocol": "https", "vcodec": "none", "acodec": "mp4a.40.2", "abr": 128 }
                  ]
                }
            """.trimIndent()
            val probeCancelExecutor = object : MediaCommandExecutor by unusedExecutor {
                override suspend fun dumpInfo(url: String, options: YtdlpProbeOptions) = parseYtdlpInfo(infoJson)
                override suspend fun download(options: YtdlpDownloadOptions) {
                    File(options.workdir, "media.m4a").writeBytes(fakeMp3)
                }

                override suspend fun probeMedia(path: File, timeoutMs: Long, isCancelled: () -> Boolean): FfprobeResult {
                    throw CancellationException("cancelled probe")
                }
            }
            val noopTools = object : ExtractionToolsManager {
                override suspend fun ensureReady() = Unit
                override suspend fun getToolsVersions() = ToolsVersionInfo(ready = true)
                override suspend fun updateYtdlpFromManifest(
                    manifest: YtdlpUpdateInfo,
                    authToken: String?,
                    apiBaseUrl: String?,
                ) = ToolUpdateResult(false, message = "noop")

                override suspend fun forceRefreshTools(
                    manifest: YtdlpUpdateInfo?,
                    authToken: String?,
                    apiBaseUrl: String?,
                ) = ToolUpdateResult(false, message = "noop")
            }

            val tagCancelRunner = SeraNodeTaskRunner(
                toolsManager = noopTools,
                executor = probeCancelExecutor,
                httpFetcher = cancellingFetcher(),
                defaultWorkRoot = tempDir,
            )
            val task = RemoteTask(
                id = "cancel_task_1",
                kind = "job",
                url = "https://www.youtube.com/watch?v=aud1",
                providerId = "youtube",
                planKeys = listOf("audio/m4a/M4A"),
            )
            val config = NodeRuntimeConfig(
                apiBaseUrl = "https://api.example.com",
                nodeToken = "tok",
                workDirPath = tempDir.absolutePath,
            )
            val outcome = tagCancelRunner.executeTask(task, config, null) { true }
            assertTrue("Expected Cancelled outcome on cancellation, got $outcome", outcome is dev.sera.node.model.TaskExecutionOutcome.Cancelled)
        } finally {
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun runCatchingCancellableRethrowsCancellationAndCapturesRegularFailures() = runTest {
        assertThrowsCancellation("runCatchingCancellable") {
            runCatchingCancellable {
                throw CancellationException("boom")
            }
        }
        val failure = runCatchingCancellable<String> {
            throw IllegalStateException("regular failure")
        }
        assertTrue(failure.isFailure)
        assertTrue(failure.exceptionOrNull() is IllegalStateException)
        val success = runCatchingCancellable { "ok" }
        assertTrue(success.isSuccess)
    }
}
