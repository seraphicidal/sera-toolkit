package dev.sera.node.extractor

import dev.sera.node.model.AudioExtractSpec
import dev.sera.node.model.ConversionSpec
import dev.sera.node.model.FetchPlan
import dev.sera.node.model.NodeRuntimeConfig
import dev.sera.node.model.ResolvedItem
import dev.sera.node.model.ResolvedPlan
import dev.sera.node.model.SeraJson
import dev.sera.node.service.NodeServicePolicy
import kotlinx.serialization.json.JsonObject
import kotlinx.coroutines.delay
import kotlinx.coroutines.test.runTest
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.io.File
import java.io.FileOutputStream
import java.nio.file.Files
import java.util.concurrent.atomic.AtomicInteger
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

class Phase1SpeedUpgradesTest {

    private fun findPythonBinary(): File? {
        val candidates = if (System.getProperty("os.name").orEmpty().lowercase().contains("win")) {
            listOf("python.exe", "python3.exe")
        } else {
            listOf("python3", "python")
        }
        val pathEntries = System.getenv("PATH").orEmpty().split(File.pathSeparator)
        for (dir in pathEntries) {
            for (name in candidates) {
                val file = File(dir, name)
                if (file.isFile && file.canExecute()) {
                    return file
                }
            }
        }
        return null
    }

    private fun createMockYtdlpZip(targetFile: File) {
        val initPy = """
import collections, os, sys

ParsedOptions = collections.namedtuple('ParsedOptions', ('parser', 'options', 'urls', 'ydl_opts'))

def parse_options(argv):
    return ParsedOptions(None, None, None, {'argv': list(argv)})

class YoutubeDL:
    def __init__(self, opts):
        self.opts = opts

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False

    def extract_info(self, url, download=False):
        sys.stderr.write('noise' * 20000 + '\n')
        sys.stderr.flush()
        return {
            'id': 'warm-test',
            'title': 'pid:' + str(os.getpid()),
            'webpage_url': url,
            'formats': [
                {'format_id': '18', 'ext': 'mp4', 'url': 'https://cdn.example.com/v.mp4', 'height': 360}
            ],
        }

    def sanitize_info(self, info):
        return info
""".trimIndent()
        ZipOutputStream(FileOutputStream(targetFile)).use { zos ->
            zos.putNextEntry(ZipEntry("yt_dlp/__init__.py"))
            zos.write(initPy.toByteArray(Charsets.UTF_8))
            zos.closeEntry()
        }
    }

    @Test
    fun warmWorkerPoolReusesSamePythonPidAcrossDumpInfoCalls() = kotlinx.coroutines.runBlocking {
        val pythonBin = findPythonBinary()
        assumeTrue("Python binary required for warm worker test", pythonBin != null)

        val tempDir = Files.createTempDirectory("sera-android-warm-worker-test").toFile()
        val zipFile = File(tempDir, "yt-dlp.zip")
        createMockYtdlpZip(zipFile)

        val pool = YtdlpWarmWorkerPool(
            pythonBinaryProvider = { pythonBin ?: File("missing") },
            ytdlpZipProvider = { zipFile },
            envProvider = { emptyMap() },
            maxPoolSize = 1,
            maxRequestsPerWorker = 10,
            idleTtlMs = 60_000L,
            startupTimeoutMs = 10_000L,
        )
        try {
            val first = pool.tryDumpInfo(
                url = "https://example.com/video-1",
                cliArgs = listOf("--dump-single-json", "--no-warnings", "--no-playlist", "https://example.com/video-1"),
                timeoutMs = 10_000L,
                isCancelled = { false },
            )
            val second = pool.tryDumpInfo(
                url = "https://example.com/video-2",
                cliArgs = listOf("--dump-single-json", "--no-warnings", "--no-playlist", "https://example.com/video-2"),
                timeoutMs = 10_000L,
                isCancelled = { false },
            )
            assertNotNull(first)
            assertNotNull(second)
            val firstTitle = first?.info?.title.asStr()
            val secondTitle = second?.info?.title.asStr()
            assertNotNull(firstTitle)
            assertTrue(firstTitle.orEmpty().startsWith("pid:"))
            assertEquals(firstTitle, secondTitle)
        } finally {
            pool.closeAll()
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun shortIdleBackoffScalesExponentiallyAndCapsAtTwoSeconds() {
        assertEquals(0L, NodeServicePolicy.computeShortIdleBackoffMs(elapsedMs = 5_000L, consecutiveShortPolls = 1))
        assertEquals(0L, NodeServicePolicy.computeShortIdleBackoffMs(elapsedMs = 25_000L, consecutiveShortPolls = 3))
        assertEquals(250L, NodeServicePolicy.computeShortIdleBackoffMs(elapsedMs = 100L, consecutiveShortPolls = 1))
        assertEquals(500L, NodeServicePolicy.computeShortIdleBackoffMs(elapsedMs = 100L, consecutiveShortPolls = 2))
        assertEquals(1_000L, NodeServicePolicy.computeShortIdleBackoffMs(elapsedMs = 100L, consecutiveShortPolls = 3))
        assertEquals(2_000L, NodeServicePolicy.computeShortIdleBackoffMs(elapsedMs = 100L, consecutiveShortPolls = 4))
        assertEquals(2_000L, NodeServicePolicy.computeShortIdleBackoffMs(elapsedMs = 100L, consecutiveShortPolls = 9))
    }

    @Test
    fun twitterHedgedRaceUsesFastFixTweetAndFastFailsOnExplicitZeroMedia() = runTest {
        val ytdlpCalls = AtomicInteger(0)
        val countingExecutor = object : MediaCommandExecutor {
            override suspend fun dumpInfo(url: String, options: YtdlpProbeOptions): ParsedYtdlpOutput {
                ytdlpCalls.incrementAndGet()
                throw seraError(SeraErrorCode.MEDIA_UNAVAILABLE, detail = "should not reach ytdlp")
            }

            override suspend fun download(options: YtdlpDownloadOptions) = Unit
            override suspend fun downloadSubtitles(options: YtdlpSubtitleOptions) = throw UnsupportedOperationException()
            override suspend fun probeMedia(path: File, timeoutMs: Long, isCancelled: () -> Boolean) =
                throw UnsupportedOperationException()

            override suspend fun keyframeAtOrBefore(path: File, seconds: Double, timeoutMs: Long, isCancelled: () -> Boolean) =
                null

            override suspend fun runFfmpeg(
                args: List<String>,
                workDir: File,
                timeoutMs: Long,
                onStdoutLine: ((String) -> Unit)?,
                isCancelled: () -> Boolean,
            ) = throw UnsupportedOperationException()
        }

        val context = ExtractionExecutionContext(
            runtimeConfig = NodeRuntimeConfig(apiBaseUrl = "https://api.example.com", nodeToken = "tok"),
            hotConfig = null,
        )

        val hedgedFetcher = object : HttpFetcher {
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
                if (url.host.contains("syndication")) {
                    delay(1_500L)
                    throw seraError(SeraErrorCode.PROVIDER_UNAVAILABLE, detail = "slow syndication")
                }
                return HttpTextResponse(
                    body = """
                        {
                          "code": 200,
                          "tweet": {
                            "id": "1850000000000000001",
                            "text": "Hedged win",
                            "author": { "name": "Tester", "screen_name": "tester" },
                            "media": {
                              "photos": [
                                { "type": "photo", "url": "https://pbs.twimg.com/media/Hedged.jpg", "width": 800, "height": 600 }
                              ]
                            }
                          }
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
            ): DirectDownloadResult = throw UnsupportedOperationException()
        }

        val extractor = TwitterExtractor(countingExecutor, hedgedFetcher)
        val hedged = extractor.resolve("https://x.com/tester/status/1850000000000000001".toHttpUrl(), context)
        assertEquals(1, hedged.media.items.size)
        assertEquals(0, ytdlpCalls.get())

        val zeroMediaFetcher = object : HttpFetcher {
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
                return if (url.host.contains("syndication")) {
                    HttpTextResponse(
                        body = """{"id_str":"1850000000000000002","text":"Just text","user":{"name":"T","screen_name":"t"},"mediaDetails":[]}""",
                        url = url.toString(),
                    )
                } else {
                    HttpTextResponse(
                        body = """{"code":200,"tweet":{"id":"1850000000000000002","text":"Just text","author":{"name":"T","screen_name":"t"},"media":{"all":[]}}}""",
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

        val zeroMediaExtractor = TwitterExtractor(countingExecutor, zeroMediaFetcher)
        var thrown: SeraException? = null
        try {
            zeroMediaExtractor.resolve("https://x.com/tester/status/1850000000000000002".toHttpUrl(), context)
        } catch (err: SeraException) {
            thrown = err
        }
        assertNotNull(thrown)
        assertEquals(SeraErrorCode.MEDIA_UNAVAILABLE, thrown?.code)
        assertEquals(0, ytdlpCalls.get())
    }

    @Test
    fun findsDirectAudioFormatCandidateAndBuildsDeferredAudioConversion() {
        val rawRoot = SeraJson.parseToJsonElement(
            """
            {
              "formats": [
                {
                  "format_id": "251",
                  "ext": "webm",
                  "protocol": "https",
                  "url": "https://cdn.example.com/audio.webm"
                }
              ]
            }
            """.trimIndent(),
        ) as JsonObject
        val fetchPlan = FetchPlan.Ytdlp(
            selector = "251/bestaudio/best",
            audio = AudioExtractSpec(format = "mp3", quality = "192K"),
        )
        val plan = ResolvedPlan(
            kind = "audio",
            container = "mp3",
            label = "MP3",
            audioBitrateKbps = 192.0,
            requiresConversion = true,
            recommended = true,
            fetch = fetchPlan,
        )
        val item = ResolvedItem(index = 0, kind = "audio", plans = listOf(plan))

        val candidate = findDirectFormatCandidate(
            rawRoot = rawRoot,
            item = item,
            plan = plan,
            fetchPlan = fetchPlan,
            allowPrivateAddresses = false,
        )
        assertNotNull(candidate)
        assertEquals("https://cdn.example.com/audio.webm", candidate?.url)
        assertEquals("webm", candidate?.sourceExt)
        assertEquals(ConversionSpec.Audio(container = "mp3", bitrateKbps = 192), candidate?.deferredConversion)
    }
}
