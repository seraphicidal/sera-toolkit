package dev.sera.node.extractor

import dev.sera.node.model.NodeRuntimeConfig
import kotlinx.coroutines.test.runTest
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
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

    @Test
    fun fxTwitterReturnsTwitterProviderExtractsQuoteMediaAndFallsBackOnNonDefinitiveFailure() = runTest {
        val context = ExtractionExecutionContext(
            runtimeConfig = NodeRuntimeConfig(apiBaseUrl = "https://api.example.com", nodeToken = "tok"),
            hotConfig = null,
        )

        val primaryFetcher = object : HttpFetcher {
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
                if (u.contains("cdn.syndication.twimg.com")) {
                    throw seraError(SeraErrorCode.NETWORK_ERROR, detail = "syndication unavailable")
                }
                return HttpTextResponse(
                    body = """
                        {
                          "code": 200,
                          "tweet": {
                            "text": "Direct FxTweet photo",
                            "author": { "name": "Alice", "screen_name": "alice" },
                            "media": {
                              "all": [
                                {
                                  "type": "photo",
                                  "id": "p1",
                                  "url": "https://pbs.twimg.com/media/FxPhoto.jpg",
                                  "width": 1200,
                                  "height": 800
                                }
                              ]
                            }
                          }
                        }
                    """.trimIndent(),
                    url = u,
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

        val primaryResolved = TwitterExtractor(noopExecutor, primaryFetcher)
            .resolve("https://x.com/alice/status/1899999999999999999".toHttpUrl(), context)
            .media
        assertEquals("twitter", primaryResolved.provider)
        assertEquals("fxtwitter", primaryResolved.metadata?.get("source")?.content)
        assertEquals("Direct FxTweet photo", primaryResolved.title)
        assertEquals(1, primaryResolved.items.size)

        val quoteFetcher = object : HttpFetcher {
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
                if (u.contains("cdn.syndication.twimg.com")) {
                    throw seraError(SeraErrorCode.NETWORK_ERROR, detail = "syndication unavailable")
                }
                return HttpTextResponse(
                    body = """
                        {
                          "code": 200,
                          "tweet": {
                            "text": "Look at this",
                            "author": { "name": "Quoter", "screen_name": "quoter" },
                            "quote": {
                              "text": "Quoted video caption",
                              "author": { "name": "OriginalAuthor", "screen_name": "orig" },
                              "media": {
                                "videos": [
                                  {
                                    "type": "video",
                                    "id": "qvid1",
                                    "url": "https://video.twimg.com/ext_tw_video/1/pu/vid/720x1280/clip.mp4",
                                    "thumbnail_url": "https://pbs.twimg.com/ext_tw_video_thumb/1/pu/img/thumb.jpg",
                                    "width": 720,
                                    "height": 1280,
                                    "duration": 12.5,
                                    "variants": [
                                      {
                                        "url": "https://video.twimg.com/ext_tw_video/1/pu/vid/720x1280/clip.mp4",
                                        "bitrate": 2176000,
                                        "content_type": "video/mp4"
                                      }
                                    ]
                                  }
                                ]
                              }
                            }
                          }
                        }
                    """.trimIndent(),
                    url = u,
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

        val quoteResolved = TwitterExtractor(noopExecutor, quoteFetcher)
            .resolve("https://x.com/quoter/status/1850000000000000000".toHttpUrl(), context)
            .media
        assertEquals("twitter", quoteResolved.provider)
        assertEquals("OriginalAuthor", quoteResolved.author)
        assertEquals("Quoted video caption", quoteResolved.title)
        assertEquals("video", quoteResolved.items.single().kind)

        var ytdlpCalled = false
        val ytdlpFallbackExecutor = object : MediaCommandExecutor {
            override suspend fun dumpInfo(url: String, options: YtdlpProbeOptions): ParsedYtdlpOutput {
                ytdlpCalled = true
                return parseYtdlpInfo(
                    """
                    {
                      "id": "1850000000000000001",
                      "title": "Fallback via yt-dlp",
                      "webpage_url": "$url",
                      "formats": [
                        { "format_id": "mp4-720", "ext": "mp4", "protocol": "https", "vcodec": "avc1", "acodec": "mp4a", "width": 1280, "height": 720 }
                      ]
                    }
                    """.trimIndent(),
                )
            }

            override suspend fun download(options: YtdlpDownloadOptions) = Unit
            override suspend fun downloadSubtitles(options: YtdlpSubtitleOptions) = throw UnsupportedOperationException()
            override suspend fun probeMedia(path: File, timeoutMs: Long, isCancelled: () -> Boolean) = throw UnsupportedOperationException()
            override suspend fun keyframeAtOrBefore(path: File, seconds: Double, timeoutMs: Long, isCancelled: () -> Boolean) = null
            override suspend fun runFfmpeg(args: List<String>, workDir: File, timeoutMs: Long, onStdoutLine: ((String) -> Unit)?, isCancelled: () -> Boolean) = throw UnsupportedOperationException()
        }
        val noMediaFxFetcher = object : HttpFetcher {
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
                if (u.contains("cdn.syndication.twimg.com")) {
                    return HttpTextResponse(body = """{"id_str":"1850000000000000001","text":"No media"}""", url = u)
                }
                return HttpTextResponse(
                    body = """{"code":200,"tweet":{"text":"No media in fx","author":{"name":"Bob"}}}""",
                    url = u,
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

        val fallbackResolved = TwitterExtractor(ytdlpFallbackExecutor, noMediaFxFetcher)
            .resolve("https://x.com/bob/status/1850000000000000001".toHttpUrl(), context)
            .media
        assertTrue(ytdlpCalled)
        assertEquals("twitter", fallbackResolved.provider)
        assertEquals("ytdlp", fallbackResolved.metadata?.get("extractionStrategy")?.content)
        assertEquals("Fallback via yt-dlp", fallbackResolved.title)
    }
}
