package dev.sera.node.extractor

import dev.sera.node.model.NodeRuntimeConfig
import dev.sera.node.model.ProviderHotConfig
import dev.sera.node.model.YoutubeHotConfig
import kotlinx.coroutines.test.runTest
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class YoutubeExtractorConfigTest {

    @Test
    fun rejectsPrivateAndLocalRemoteHotConfigPotProviderUrls() {
        val baseConfig = NodeRuntimeConfig(
            apiBaseUrl = "https://api.example.com",
            nodeToken = "tok",
        )
        val blockedRemoteUrls = listOf(
            "http://127.0.0.1:4416",
            "http://127.0.0.1",
            "http://localhost:4416",
            "https://localhost",
            "http://192.168.1.50:4416",
            "http://192.168.1.50",
            "http://10.0.0.5",
            "http://169.254.169.254",
            "http://[::1]",
            "https://metadata.google.internal",
            "https://bgutil.local",
            "https://pot.example.com:8443",
        )
        for (candidate in blockedRemoteUrls) {
            val hotConfig = ProviderHotConfig(
                youtube = YoutubeHotConfig(potProviderUrl = candidate),
            )
            assertNull(
                "Expected remote hotConfig potProviderUrl to be rejected: $candidate",
                YoutubeExtractor.configuredPotProviderUrl(baseConfig, hotConfig),
            )
        }
    }

    @Test
    fun allowsPublicRemoteHotConfigPotProviderUrlWhenLocalSettingsBlank() {
        val baseConfig = NodeRuntimeConfig(
            apiBaseUrl = "https://api.example.com",
            nodeToken = "tok",
            youtubePotProviderUrl = "   ",
        )
        assertEquals(
            "https://pot.example.com",
            YoutubeExtractor.configuredPotProviderUrl(
                baseConfig,
                ProviderHotConfig(youtube = YoutubeHotConfig(potProviderUrl = "https://pot.example.com/")),
            ),
        )
        assertEquals(
            "https://pot.example.com/bgutil",
            YoutubeExtractor.configuredPotProviderUrl(
                baseConfig,
                ProviderHotConfig(youtube = YoutubeHotConfig(potProviderUrl = "https://pot.example.com/bgutil/")),
            ),
        )
    }

    @Test
    fun givesNonBlankLocalOperatorSettingsPrecedenceOverHotConfigDefaultsAndAllowsLanBgutil() = runTest {
        val minimalYoutubeJson = """
            {
              "id": "abc",
              "title": "Precedence Test",
              "webpage_url": "https://www.youtube.com/watch?v=abc",
              "formats": [
                { "format_id": "18", "ext": "mp4", "protocol": "https", "vcodec": "avc1", "acodec": "mp4a", "width": 640, "height": 360 }
              ]
            }
        """.trimIndent()
        var capturedArgs: List<String>? = null
        val executor = object : MediaCommandExecutor {
            override suspend fun dumpInfo(url: String, options: YtdlpProbeOptions): ParsedYtdlpOutput {
                capturedArgs = options.extractorArgs
                return parseYtdlpInfo(minimalYoutubeJson)
            }

            override suspend fun download(options: YtdlpDownloadOptions) = Unit
            override suspend fun downloadSubtitles(options: YtdlpSubtitleOptions) = throw UnsupportedOperationException()
            override suspend fun probeMedia(path: File, timeoutMs: Long, isCancelled: () -> Boolean) = throw UnsupportedOperationException()
            override suspend fun keyframeAtOrBefore(path: File, seconds: Double, timeoutMs: Long, isCancelled: () -> Boolean) = null
            override suspend fun runFfmpeg(args: List<String>, workDir: File, timeoutMs: Long, onStdoutLine: ((String) -> Unit)?, isCancelled: () -> Boolean) = throw UnsupportedOperationException()
        }

        val extractor = YoutubeExtractor(executor)
        val lanConfig = NodeRuntimeConfig(
            apiBaseUrl = "https://api.example.com",
            nodeToken = "tok",
            youtubePlayerClients = "android",
            youtubePotProviderUrl = "http://192.168.1.50:4416/",
        )
        val hotConfig = ProviderHotConfig(
            youtube = YoutubeHotConfig(
                playerClients = listOf("web_safari"),
                potProviderUrl = "https://pot.example.com",
            ),
        )

        assertEquals(
            "http://192.168.1.50:4416",
            YoutubeExtractor.configuredPotProviderUrl(lanConfig, hotConfig),
        )
        assertEquals(
            "http://127.0.0.1:4416",
            YoutubeExtractor.configuredPotProviderUrl(
                lanConfig.copy(youtubePotProviderUrl = "http://127.0.0.1:4416"),
                hotConfig,
            ),
        )

        extractor.resolve(
            "https://www.youtube.com/watch?v=abc".toHttpUrl(),
            ExtractionExecutionContext(runtimeConfig = lanConfig, hotConfig = hotConfig),
        )
        assertEquals(
            listOf(
                "youtube:player_client=android",
                "youtubepot-bgutilhttp:base_url=http://192.168.1.50:4416",
            ),
            capturedArgs,
        )
    }

    @Test
    fun probesYoutubeFastWithoutJsRuntimeFirstAndFallsBackToEjsOnFormatUnavailable() = runTest {
        val minimalYoutubeJson = """
            {
              "id": "fastyt",
              "title": "Fast YouTube",
              "webpage_url": "https://www.youtube.com/watch?v=fastyt",
              "formats": [
                { "format_id": "18", "ext": "mp4", "protocol": "https", "vcodec": "avc1", "acodec": "mp4a", "width": 640, "height": 360 }
              ]
            }
        """.trimIndent()
        val attempts = ArrayList<YtdlpProbeOptions>()
        val executor = object : MediaCommandExecutor {
            override suspend fun dumpInfo(url: String, options: YtdlpProbeOptions): ParsedYtdlpOutput {
                attempts.add(options)
                if (attempts.size == 1) {
                    throw seraError(SeraErrorCode.MEDIA_UNAVAILABLE, detail = "Requested format is not available")
                }
                return parseYtdlpInfo(minimalYoutubeJson)
            }

            override suspend fun download(options: YtdlpDownloadOptions) = Unit
            override suspend fun downloadSubtitles(options: YtdlpSubtitleOptions) = throw UnsupportedOperationException()
            override suspend fun probeMedia(path: File, timeoutMs: Long, isCancelled: () -> Boolean) = throw UnsupportedOperationException()
            override suspend fun keyframeAtOrBefore(path: File, seconds: Double, timeoutMs: Long, isCancelled: () -> Boolean) = null
            override suspend fun runFfmpeg(args: List<String>, workDir: File, timeoutMs: Long, onStdoutLine: ((String) -> Unit)?, isCancelled: () -> Boolean) = throw UnsupportedOperationException()
        }

        val extractor = YoutubeExtractor(executor)
        val result = extractor.resolve(
            "https://www.youtube.com/watch?v=fastyt".toHttpUrl(),
            ExtractionExecutionContext(
                runtimeConfig = NodeRuntimeConfig(apiBaseUrl = "https://api.example.com", nodeToken = "tok"),
                hotConfig = null,
            ),
        )
        assertEquals(2, attempts.size)
        assertFalse(attempts[0].enableJsRuntime)
        assertTrue(attempts[0].skipManifests)
        assertTrue(attempts[1].enableJsRuntime)
        assertFalse(attempts[1].skipManifests)
        assertEquals("Fast YouTube", result.media.title)

        val fastArgs = YtdlpCommandBuilder.buildDumpInfoArgs(
            url = "https://www.youtube.com/watch?v=fastyt",
            options = attempts[0],
            runtimePaths = YtdlpRuntimePaths(quickjsPath = "/data/libqjs.so", ejsCacheDir = File("/tmp/ejs")),
        )
        assertTrue(fastArgs.contains("--no-js-runtimes"))
        assertTrue(fastArgs.contains("--no-remote-components"))
        assertFalse(fastArgs.contains("--js-runtimes"))
        assertTrue(fastArgs.contains("youtube:skip=translated_subs,hls,dash"))
    }
}
