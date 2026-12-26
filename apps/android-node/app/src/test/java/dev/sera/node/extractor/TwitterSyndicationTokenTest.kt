package dev.sera.node.extractor

import dev.sera.node.model.NodeRuntimeConfig
import kotlinx.coroutines.test.runTest
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.Assert.assertEquals
import org.junit.Test
import java.io.File

class TwitterSyndicationTokenTest {
    private val noopExecutor = object : MediaCommandExecutor {
        override suspend fun dumpInfo(url: String, options: YtdlpProbeOptions): ParsedYtdlpOutput =
            throw UnsupportedOperationException()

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

    @Test
    fun syndicationRequestUsesJsBase36TokenVectors() = runTest {
        val vectors = listOf(
            "1" to "bhi2ay3f28n",
            "20" to "6dq1a2xwd93",
            "999" to "8uqo9xs4uzm",
            "12345" to "31esng3xq8a",
            "1000000000000000" to "353i5ab8p5f",
            "1234567890123456789" to "2zqic77uqyk",
            "1460323737035677698" to "3jfqq1vhqna",
            "1628832338187636740" to "3y54libozsy",
            "1750000000000000000" to "48psc4zagul",
            "1850000000000000000" to "4hfy2jnxph",
            "1899999999999999999" to "4ltxr9b3f",
            "2000000000000000000" to "4uj6o5owj98",
            "9223372036854775807" to "mcw2svce2ao",
            "18446744073709551615" to "18ps5lqos4lc",
        )

        val context = ExtractionExecutionContext(
            runtimeConfig = NodeRuntimeConfig(apiBaseUrl = "https://api.example.com", nodeToken = "tok"),
            hotConfig = null,
        )

        for ((tweetId, expectedToken) in vectors) {
            var observedToken: String? = null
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
                    observedToken = url.queryParameter("token")
                    return HttpTextResponse(
                        body = """
                            {
                              "id_str": "$tweetId",
                              "text": "Test tweet",
                              "user": { "name": "Tester", "screen_name": "tester" },
                              "mediaDetails": [
                                {
                                  "type": "photo",
                                  "media_url_https": "https://pbs.twimg.com/media/Test.jpg",
                                  "original_info": { "width": 800, "height": 600 }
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
                ): DirectDownloadResult = throw UnsupportedOperationException()
            }

            val extractor = TwitterExtractor(noopExecutor, fakeFetcher)
            extractor.resolve("https://x.com/tester/status/$tweetId".toHttpUrl(), context)
            assertEquals("Mismatch for tweetId=$tweetId", expectedToken, observedToken)
        }
    }

    @Test
    fun doubleToBase36MatchesJsEdgeVectors() {
        assertEquals("0", doubleToBase36(0.0))
        assertEquals("1", doubleToBase36(1.0))
        assertEquals("0.i", doubleToBase36(0.5))
        assertEquals("0.zzzzzzzzzza", doubleToBase36(0.9999999999999999))
        assertEquals("z.zzzzzzzzz", doubleToBase36(35.99999999999999))
        assertEquals("2gosa7pa2gv", doubleToBase36(9007199254740991.0))
        assertEquals("l3r41ifs0p800", doubleToBase36(1e20))
        assertEquals("2oy99wnkl1a000000000", doubleToBase36(1e30))
        assertEquals("", computeSyndicationToken("0"))
        assertEquals("", computeSyndicationToken("not-a-number"))
    }
}
