package dev.sera.node.extractor

import dev.sera.node.model.ConversionSpec
import dev.sera.node.model.FetchPlan
import dev.sera.node.model.NodeRuntimeConfig
import kotlinx.coroutines.test.runTest
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class YoutubePostExtractorTest {
    private val postId = "UgkxzYHXN_AZxRuPd_6Rzhco1SIKT3ifYZqj"

    private fun baseContext(): ExtractionExecutionContext =
        ExtractionExecutionContext(
            runtimeConfig = NodeRuntimeConfig(
                apiBaseUrl = "https://sera.example",
                nodeId = "test-node",
                nodeToken = "secret",
            ),
            hotConfig = null,
        )

    private fun stubExecutor(
        onDumpInfo: (String, YtdlpProbeOptions) -> ParsedYtdlpOutput = { _, _ ->
            throw AssertionError("unexpected dumpInfo call")
        },
    ): MediaCommandExecutor = object : MediaCommandExecutor {
        override suspend fun dumpInfo(url: String, options: YtdlpProbeOptions): ParsedYtdlpOutput =
            onDumpInfo(url, options)

        override suspend fun download(options: YtdlpDownloadOptions) = throw AssertionError("unused")
        override suspend fun downloadSubtitles(options: YtdlpSubtitleOptions): File = throw AssertionError("unused")
        override suspend fun probeMedia(path: File, timeoutMs: Long, isCancelled: () -> Boolean): FfprobeResult =
            throw AssertionError("unused")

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
        ): CommandOutput = throw AssertionError("unused")
    }

    private fun stubFetcher(
        onFetchText: (HttpUrl, Map<String, String>) -> HttpTextResponse,
        onHead: (HttpUrl) -> HttpHeadResponse = { url ->
            HttpHeadResponse(status = 200, contentType = "image/png", contentLength = 120_000L, url = url.toString())
        },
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
        ): HttpTextResponse = onFetchText(url, headers)

        override suspend fun head(
            url: HttpUrl,
            headers: Map<String, String>,
            allowPrivateAddresses: Boolean,
            timeoutMs: Long,
            userAgent: String,
            isCancelled: () -> Boolean,
        ): HttpHeadResponse = onHead(url)

        override suspend fun downloadDirect(
            url: String,
            destination: File,
            maxBytes: Long,
            timeoutMs: Long,
            allowPrivateAddresses: Boolean,
            allowUrl: (HttpUrl) -> Boolean,
            isCancelled: () -> Boolean,
            onProgress: (DirectDownloadProgress) -> Unit,
        ): DirectDownloadResult = throw AssertionError("unused")
    }

    private fun wrapHtml(jsonBody: String): String =
        "<!doctype html><html><head><script>var ytInitialData = $jsonBody;</script></head></html>"

    @Test
    fun parsesGoogleImageUrlsAndYtInitialDataVariants() {
        val parsed = parseGoogleImageUrl(
            "https://yt3.ggpht.com/abcToken=s852-c-fcrop64=1,08d00000f72fffff-rw-nd-v1",
        )
        assertEquals("https://yt3.ggpht.com/abcToken=s0", parsed?.fullUrl)
        assertEquals("https://yt3.ggpht.com/abcToken=s0-rwa", parsed?.animatedWebpUrl)
        assertEquals(false, parsed?.isAnimatedHint)

        val animated = parseGoogleImageUrl(
            "//yt3.ggpht.com/gifToken=s480-c-fcrop64=1,00000000ffffffff-nd-v1-rwa",
        )
        assertEquals("https://yt3.ggpht.com/gifToken=s0", animated?.fullUrl)
        assertEquals(true, animated?.isAnimatedHint)

        val mobileHtml = """<script>var ytInitialData = '\x7b"ok":true,"note":"edge \x7d;</script>"\x7d';</script>"""
        assertTrue(extractYtInitialData(mobileHtml)?.get("ok") != null)
    }

    @Test
    fun resolvesMultiImageCarouselAndAnimatedGifCommunityPosts() = runTest {
        val html = wrapHtml(
            """
            {
              "contents": {
                "backstagePostThreadRenderer": {
                  "post": {
                    "backstagePostRenderer": {
                      "postId": "$postId",
                      "authorText": { "runs": [{ "text": "sonwooang" }] },
                      "contentText": { "runs": [{ "text": "Holiday gallery" }] },
                      "backstageAttachment": {
                        "postMultiImageRenderer": {
                          "images": [
                            {
                              "backstageImageRenderer": {
                                "image": {
                                  "thumbnails": [
                                    { "url": "https://yt3.ggpht.com/imgA=s400-c-fcrop64=1,00000000ffffffff-rw-nd-v1", "width": 400, "height": 400 },
                                    { "url": "https://yt3.ggpht.com/imgA=s852-c-fcrop64=1,00000000ffffffff-rw-nd-v1", "width": 852, "height": 852 }
                                  ]
                                }
                              }
                            },
                            {
                              "backstageImageRenderer": {
                                "image": {
                                  "thumbnails": [
                                    { "url": "https://yt3.ggpht.com/gifB=s480-c-fcrop64=1,00000000ffffffff-nd-v1-rwa", "width": 480, "height": 480 }
                                  ]
                                }
                              }
                            }
                          ]
                        }
                      }
                    }
                  }
                }
              }
            }
            """.trimIndent(),
        )

        val fetcher = stubFetcher(
            onFetchText = { url, _ -> HttpTextResponse(body = html, url = url.toString()) },
            onHead = { url ->
                if (url.toString().contains("gifB")) {
                    HttpHeadResponse(status = 200, contentType = "image/gif", contentLength = 5_000_000L, url = url.toString())
                } else {
                    HttpHeadResponse(status = 200, contentType = "image/png", contentLength = 119_746L, url = url.toString())
                }
            },
        )

        val extractor = YoutubeExtractor(stubExecutor(), fetcher)
        val result = extractor.resolve("https://www.youtube.com/post/$postId".toHttpUrl(), baseContext())

        assertEquals("collection", result.media.type)
        assertEquals("Holiday gallery", result.media.title)
        assertEquals("sonwooang", result.media.author)
        assertEquals(2, result.media.items.size)
        assertEquals("image", result.media.items[0].kind)
        assertEquals("png", result.media.items[0].container)
        assertEquals(FetchPlan.Direct(url = "https://yt3.ggpht.com/imgA=s0"), result.media.items[0].plans[0].fetch)
        assertEquals("gif", result.media.items[1].kind)
        assertEquals("gif", result.media.items[1].container)
        assertEquals(
            listOf("gif/gif/Original", "gif/webp/Animated WebP", "video/mp4/MP4", "video/webm/WebM"),
            result.media.items[1].plans.map { "${it.kind}/${it.container}/${it.label}" },
        )
        assertEquals(ConversionSpec.Video(container = "mp4"), result.media.items[1].plans[2].convert)
    }

    @Test
    fun resolvesImagePollAndSharedPost() = runTest {
        val pollHtml = wrapHtml(
            """
            {
              "contents": {
                "backstagePostThreadRenderer": {
                  "post": {
                    "sharedPostRenderer": {
                      "postId": "$postId",
                      "displayName": { "runs": [{ "text": "Reposter" }] },
                      "originalPost": {
                        "backstagePostRenderer": {
                          "postId": "UgkxOrig123456",
                          "contentText": { "runs": [{ "text": "Vote now" }] },
                          "backstageAttachment": {
                            "pollRenderer": {
                              "choices": [
                                {
                                  "text": { "runs": [{ "text": "Cat" }] },
                                  "image": { "thumbnails": [{ "url": "https://yt3.ggpht.com/cat=s640-rw", "width": 640, "height": 640 }] }
                                },
                                {
                                  "text": { "runs": [{ "text": "Dog" }] },
                                  "image": { "thumbnails": [{ "url": "https://yt3.ggpht.com/dog=s640-rw", "width": 640, "height": 640 }] }
                                }
                              ]
                            }
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
            """.trimIndent(),
        )
        val fetcher = stubFetcher(
            onFetchText = { url, _ -> HttpTextResponse(body = pollHtml, url = url.toString()) },
        )
        val extractor = YoutubeExtractor(stubExecutor(), fetcher)
        val result = extractor.resolve("https://www.youtube.com/post/$postId".toHttpUrl(), baseContext())

        assertEquals("Reposter", result.media.author)
        assertEquals(listOf("Cat", "Dog"), result.media.items.map { it.title })
    }

    @Test
    fun resolvesAttachedVideoWithExplicitYtdlpTarget() = runTest {
        val videoHtml = wrapHtml(
            """
            {
              "contents": {
                "backstagePostThreadRenderer": {
                  "post": {
                    "backstagePostRenderer": {
                      "postId": "$postId",
                      "contentText": { "runs": [{ "text": "Watch now!" }] },
                      "backstageAttachment": {
                        "videoRenderer": {
                          "videoId": "as_kxJn4Xwc",
                          "title": { "runs": [{ "text": "Robot Arm" }] }
                        }
                      }
                    }
                  }
                }
              }
            }
            """.trimIndent(),
        )

        var probedUrl: String? = null
        val videoJson = """
            {
              "id": "as_kxJn4Xwc",
              "_type": "video",
              "title": "Robot Arm",
              "webpage_url": "https://www.youtube.com/watch?v=as_kxJn4Xwc",
              "duration": 120,
              "thumbnail": "https://i.ytimg.com/vi/as_kxJn4Xwc/hqdefault.jpg",
              "formats": [
                { "format_id": "140", "ext": "m4a", "protocol": "https", "vcodec": "none", "acodec": "mp4a.40.2", "abr": 128 },
                { "format_id": "137", "ext": "mp4", "protocol": "https", "vcodec": "avc1.640028", "acodec": "none", "width": 1920, "height": 1080 }
              ]
            }
        """.trimIndent()
        val executor = stubExecutor { url, _ ->
            probedUrl = url
            parseYtdlpInfo(videoJson)
        }
        val fetcher = stubFetcher(
            onFetchText = { url, _ -> HttpTextResponse(body = videoHtml, url = url.toString()) },
        )

        val extractor = YoutubeExtractor(executor, fetcher)
        val result = extractor.resolve("https://www.youtube.com/post/$postId".toHttpUrl(), baseContext())

        assertEquals("https://www.youtube.com/watch?v=as_kxJn4Xwc", probedUrl)
        assertEquals("https://www.youtube.com/post/$postId", result.media.url)
        val ytdlpPlans = result.media.items.flatMap { it.plans }.mapNotNull { it.fetch as? FetchPlan.Ytdlp }
        assertTrue(ytdlpPlans.isNotEmpty())
        assertTrue(ytdlpPlans.all { it.target == "https://www.youtube.com/watch?v=as_kxJn4Xwc" })
    }

    @Test
    fun mapsUnsupportedTextPostMembersOnlyAndTabErrorsCleanly() = runTest {
        val textHtml = wrapHtml(
            """
            {
              "contents": {
                "backstagePostThreadRenderer": {
                  "post": {
                    "backstagePostRenderer": {
                      "postId": "$postId",
                      "contentText": { "runs": [{ "text": "Plain text" }] }
                    }
                  }
                }
              }
            }
            """.trimIndent(),
        )
        val textExtractor = YoutubeExtractor(
            stubExecutor(),
            stubFetcher(onFetchText = { url, _ -> HttpTextResponse(body = textHtml, url = url.toString()) }),
        )
        val textErr = runCatching {
            textExtractor.resolve("https://www.youtube.com/post/$postId".toHttpUrl(), baseContext())
        }.exceptionOrNull() as SeraException
        assertEquals(SeraErrorCode.MEDIA_UNAVAILABLE, textErr.code)

        val membersHtml = wrapHtml(
            """
            {
              "contents": {
                "backstagePostThreadRenderer": {
                  "post": {
                    "backstagePostRenderer": {
                      "postId": "$postId",
                      "sponsorsOnlyBadge": { "sponsorsOnlyBadgeRenderer": {} },
                      "contentText": { "runs": [{ "text": "Members only" }] }
                    }
                  }
                }
              }
            }
            """.trimIndent(),
        )
        val membersExtractor = YoutubeExtractor(
            stubExecutor(),
            stubFetcher(onFetchText = { url, _ -> HttpTextResponse(body = membersHtml, url = url.toString()) }),
        )
        val membersErr = runCatching {
            membersExtractor.resolve("https://www.youtube.com/post/$postId".toHttpUrl(), baseContext())
        }.exceptionOrNull() as SeraException
        assertEquals(SeraErrorCode.PRIVATE_CONTENT, membersErr.code)

        val ytdlpTabErr = classifyYtdlpFailure(
            "ERROR: [youtube:tab] post: This channel does not have a $postId tab",
            1,
        )
        assertEquals(SeraErrorCode.UNSUPPORTED_SOURCE, ytdlpTabErr.code)
    }
}
