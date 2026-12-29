package dev.sera.node.extractor

import dev.sera.node.model.ConversionSpec
import dev.sera.node.model.FetchHeaders
import dev.sera.node.model.FetchPlan
import dev.sera.node.model.ResolvedItem
import dev.sera.node.model.ResolvedMedia
import dev.sera.node.model.ResolvedPlan
import kotlinx.serialization.json.JsonPrimitive
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

private val TIKTOK_PHOTO_PATH_REGEX = Regex("""^/(@[^/]+)/photo/(\d+)""")
private val VIMEO_ID_REGEX = Regex(
    """^/(?:video/|channels/[^/]+/|groups/[^/]+/videos/)?(\d{6,})(?:/([0-9a-z]+))?/?$""",
    RegexOption.IGNORE_CASE,
)
private val SNAPCHAT_PUBLIC_PATH_REGEX = Regex("""^/(spotlight|add|p|t)/""")
private val SNAPCHAT_CREATOR_SPOTLIGHT_REGEX = Regex("""^/@[^/]+/spotlight/([^/]+)""")
private val THREADS_USER_POST_REGEX = Regex("""^/@([A-Za-z0-9._]+)/post/([A-Za-z0-9_-]+)""")
private val THREADS_SHORT_POST_REGEX = Regex("""^/t/([A-Za-z0-9_-]+)""")
private val THREADS_IMAGE_PATH_REGEX = Regex("""/t51\.\d+-15/""")
private val VIDEO_TAG_REGEX = Regex("""<video\b([^>]*)>(.*?)</video>""", setOf(RegexOption.IGNORE_CASE, RegexOption.DOT_MATCHES_ALL))
private val SOURCE_SRC_REGEX = Regex("""<source\b[^>]*\bsrc=["']([^"']+)["']""", RegexOption.IGNORE_CASE)
private val IMG_TAG_REGEX = Regex("""<img\b([^>]*)/?>""", RegexOption.IGNORE_CASE)
private val SRC_ATTR_REGEX = Regex("""\bsrc=["']([^"']+)["']""", RegexOption.IGNORE_CASE)
private val POSTER_ATTR_REGEX = Regex("""\bposter=["']([^"']+)["']""", RegexOption.IGNORE_CASE)
private val BODY_TEXT_CONTAINER_REGEX = Regex(
    """<div\b[^>]*\bclass=["'][^"']*BodyTextContainer[^"']*["'][^>]*>(.*?)</div>""",
    setOf(RegexOption.IGNORE_CASE, RegexOption.DOT_MATCHES_ALL),
)
private val HTML_BR_P_REGEX = Regex("""<(?:br\s*/?|/p)>""", RegexOption.IGNORE_CASE)
private val HTML_TAG_REGEX = Regex("""<[^>]+>""")

const val THREADS_EMBED_AGENT = "SERA.toolkit (+https://github.com/seraphicidal/sera-toolkit)"

class TiktokExtractor(
    executor: MediaCommandExecutor,
) : YtdlpBaseExtractor(executor) {

    override val id: String = "tiktok"
    override val label: String = "TikTok"
    override val hosts: List<String> = TIKTOK_HOSTS

    override fun normalize(url: HttpUrl): HttpUrl {
        val rawHost = url.host.lowercase()
        val targetHost = if (rawHost == "vm.tiktok.com" || rawHost == "vt.tiktok.com") rawHost else "www.tiktok.com"
        val updatedPath = TIKTOK_PHOTO_PATH_REGEX.replace(url.encodedPath) { m ->
            "/${m.groupValues[1]}/video/${m.groupValues[2]}"
        }
        return normalizeUrl(
            url.newBuilder()
                .scheme("https")
                .host(targetHost)
                .encodedPath(updatedPath)
                .build(),
        )
    }

    override fun wantsPlaylist(url: HttpUrl): Boolean = true

    override fun treatsSilentShortVideoAsGif(): Boolean = true
}

class TwitchExtractor(
    executor: MediaCommandExecutor,
) : YtdlpBaseExtractor(executor) {

    override val id: String = "twitch"
    override val label: String = "Twitch"
    override val hosts: List<String> = TWITCH_HOSTS

    override fun normalize(url: HttpUrl): HttpUrl {
        val cleanHost = stripWww(url.host.lowercase())
        val targetHost = if (cleanHost == "m.twitch.tv") "www.twitch.tv" else url.host
        return normalizeUrl(
            url.newBuilder()
                .scheme("https")
                .host(targetHost)
                .build(),
        )
    }

    override suspend fun resolve(
        url: HttpUrl,
        context: ExtractionExecutionContext,
    ): ExtractorResolveResult {
        val segments = url.pathSegments.filter { it.isNotEmpty() }
        val clipIndex = segments.indexOf("clip")
        val isClip = (stripWww(url.host.lowercase()) == "clips.twitch.tv" && segments.isNotEmpty()) ||
            (clipIndex >= 0 && segments.getOrNull(clipIndex + 1) != null)
        val isVod = segments.firstOrNull() == "videos" && segments.getOrNull(1) != null
        if (!isClip && !isVod) {
            throw seraError(
                SeraErrorCode.LIVE_IN_PROGRESS,
                message = "Only Twitch clips and past broadcasts can be downloaded.",
                hint = "Use a link to a clip or a VOD rather than a channel.",
                detail = "twitch: ${segments.size} path segments, neither clip nor vod",
            )
        }
        return super.resolve(url, context)
    }
}

class VimeoExtractor(
    executor: MediaCommandExecutor,
) : YtdlpBaseExtractor(executor) {

    override val id: String = "vimeo"
    override val label: String = "Vimeo"
    override val hosts: List<String> = VIMEO_HOSTS

    override fun normalize(url: HttpUrl): HttpUrl {
        val httpsUrl = url.newBuilder().scheme("https").build()
        if (httpsUrl.host.lowercase() == "player.vimeo.com") return normalizeUrl(httpsUrl)
        val match = VIMEO_ID_REGEX.find(httpsUrl.encodedPath) ?: return normalizeUrl(httpsUrl)
        val videoId = match.groupValues[1]
        val hash = match.groupValues[2].takeIf { it.isNotEmpty() } ?: httpsUrl.queryParameter("h")
        val embedBuilder = "https://player.vimeo.com/video/$videoId".toHttpUrl().newBuilder()
        if (!hash.isNullOrBlank()) embedBuilder.setQueryParameter("h", hash)
        return normalizeUrl(embedBuilder.build())
    }

    override fun requestHeaders(
        url: HttpUrl,
        context: ExtractionExecutionContext,
    ): FetchHeaders = FetchHeaders(referer = "https://vimeo.com/")
}

class SoundcloudExtractor(
    executor: MediaCommandExecutor,
) : YtdlpBaseExtractor(executor) {

    override val id: String = "soundcloud"
    override val label: String = "SoundCloud"
    override val hosts: List<String> = SOUNDCLOUD_HOSTS

    override fun normalize(url: HttpUrl): HttpUrl {
        val cleanHost = stripWww(url.host.lowercase())
        val targetHost = if (cleanHost == "m.soundcloud.com") "soundcloud.com" else url.host
        return normalizeUrl(
            url.newBuilder()
                .scheme("https")
                .host(targetHost)
                .build(),
        )
    }

    override fun wantsPlaylist(url: HttpUrl): Boolean = url.encodedPath.contains("/sets/")

    override fun multiItemType(url: HttpUrl): String =
        if (wantsPlaylist(url)) "playlist" else "collection"
}

class FacebookExtractor(
    executor: MediaCommandExecutor,
) : YtdlpBaseExtractor(executor) {

    override val id: String = "facebook"
    override val label: String = "Facebook"
    override val hosts: List<String> = FACEBOOK_HOSTS

    override fun normalize(url: HttpUrl): HttpUrl {
        val cleanHost = stripWww(url.host.lowercase())
        val targetHost = if (cleanHost == "m.facebook.com" || cleanHost == "web.facebook.com" || cleanHost == "facebook.com") {
            "www.facebook.com"
        } else {
            url.host
        }
        return normalizeUrl(
            url.newBuilder()
                .scheme("https")
                .host(targetHost)
                .build(),
        )
    }
}

class PinterestExtractor(
    executor: MediaCommandExecutor,
) : YtdlpBaseExtractor(executor) {

    override val id: String = "pinterest"
    override val label: String = "Pinterest"
    override val hosts: List<String> = PINTEREST_HOSTS

    override fun normalize(url: HttpUrl): HttpUrl =
        normalizeUrl(url.newBuilder().scheme("https").build())
}

class BandcampExtractor(
    executor: MediaCommandExecutor,
) : YtdlpBaseExtractor(executor) {

    override val id: String = "bandcamp"
    override val label: String = "Bandcamp"
    override val hosts: List<String> = BANDCAMP_HOSTS

    override fun normalize(url: HttpUrl): HttpUrl = normalizeUrl(url)

    override fun wantsPlaylist(url: HttpUrl): Boolean = url.encodedPath.startsWith("/album/")

    override fun multiItemType(url: HttpUrl): String =
        if (wantsPlaylist(url)) "playlist" else "collection"
}

class DailymotionExtractor(
    executor: MediaCommandExecutor,
) : YtdlpBaseExtractor(executor) {

    override val id: String = "dailymotion"
    override val label: String = "Dailymotion"
    override val hosts: List<String> = DAILYMOTION_HOSTS

    override fun normalize(url: HttpUrl): HttpUrl {
        val httpsUrl = url.newBuilder().scheme("https").build()
        if (stripWww(httpsUrl.host.lowercase()) == "dai.ly") {
            val id = httpsUrl.pathSegments.firstOrNull { it.isNotEmpty() }
            if (id != null) {
                val target = "https://www.dailymotion.com/video/".toHttpUrl()
                    .newBuilder()
                    .addPathSegment(id)
                    .build()
                return normalizeUrl(target)
            }
        }
        return normalizeUrl(httpsUrl)
    }
}

class TumblrExtractor(
    executor: MediaCommandExecutor,
) : YtdlpBaseExtractor(executor) {

    override val id: String = "tumblr"
    override val label: String = "Tumblr"
    override val hosts: List<String> = TUMBLR_HOSTS

    override fun normalize(url: HttpUrl): HttpUrl = normalizeUrl(url)

    override fun wantsPlaylist(url: HttpUrl): Boolean = true
}

class SnapchatExtractor(
    executor: MediaCommandExecutor,
) : YtdlpBaseExtractor(executor) {

    override val id: String = "snapchat"
    override val label: String = "Snapchat"
    override val hosts: List<String> = SNAPCHAT_HOSTS

    override fun normalize(url: HttpUrl): HttpUrl {
        val spotlight = SNAPCHAT_CREATOR_SPOTLIGHT_REGEX.find(url.encodedPath)?.groupValues?.get(1)
        val builder = url.newBuilder().scheme("https")
        if (spotlight != null) {
            builder.encodedPath("/spotlight/$spotlight")
        }
        return normalizeUrl(builder.build())
    }

    override suspend fun resolve(
        url: HttpUrl,
        context: ExtractionExecutionContext,
    ): ExtractorResolveResult {
        val isShortHost = stripWww(url.host.lowercase()) == "t.snapchat.com"
        val isPublic = SNAPCHAT_PUBLIC_PATH_REGEX.containsMatchIn(url.encodedPath) ||
            (isShortHost && url.encodedPath.length > 1)
        if (!isPublic) {
            throw seraError(
                SeraErrorCode.PRIVATE_CONTENT,
                message = "Only public Snapchat Spotlight posts can be processed.",
                detail = "snapchat: path is not a public surface",
            )
        }
        return super.resolve(url, context)
    }
}

data class ThreadsPostRef(
    val code: String,
    val user: String? = null,
)

data class ThreadsMediaEntry(
    val kind: String,
    val url: String,
    val poster: String? = null,
)

data class ThreadsEmbedResult(
    val media: List<ThreadsMediaEntry>,
    val text: String? = null,
)

fun threadsPostRefFrom(url: HttpUrl): ThreadsPostRef? {
    val post = THREADS_USER_POST_REGEX.find(url.encodedPath)
    if (post != null) {
        return ThreadsPostRef(code = post.groupValues[2], user = post.groupValues[1])
    }
    val short = THREADS_SHORT_POST_REGEX.find(url.encodedPath)
    return short?.let { ThreadsPostRef(code = it.groupValues[1]) }
}

private fun threadsMediaUrl(raw: String?): String? {
    if (raw.isNullOrBlank()) return null
    val decoded = decodeHtmlEntities(raw)
    val parsed = decoded.toHttpUrlOrNull() ?: return null
    if (
        !parsed.isHttps ||
        parsed.encodedUsername.isNotEmpty() ||
        parsed.encodedPassword.isNotEmpty() ||
        parsed.port != 443 ||
        !hostMatchesAny(parsed.host, DEFAULT_INSTAGRAM_CDN_HOSTS)
    ) {
        return null
    }
    return parsed.toString()
}

fun parseThreadsEmbedHtml(html: String): ThreadsEmbedResult? {
    val marker = html.indexOf("OuterContainerFull")
    if (marker < 0) return null
    val start = html.lastIndexOf("<div", marker).let { if (it < 0) marker else it }
    val slice = html.substring(start)
    val end = slice.indexOf("PostDateContainer")
    val postHtml = if (end < 0) slice else slice.substring(0, end)

    val media = ArrayList<ThreadsMediaEntry>()
    val seen = HashSet<String>()

    data class LocatedMedia(val offset: Int, val entry: ThreadsMediaEntry)
    val located = ArrayList<LocatedMedia>()

    for (videoMatch in VIDEO_TAG_REGEX.findAll(postHtml)) {
        val attrs = videoMatch.groupValues[1]
        val inner = videoMatch.groupValues[2]
        val sourceSrc = SOURCE_SRC_REGEX.find(inner)?.groupValues?.get(1)
            ?: SRC_ATTR_REGEX.find(attrs)?.groupValues?.get(1)
        val url = threadsMediaUrl(sourceSrc) ?: continue
        val poster = threadsMediaUrl(POSTER_ATTR_REGEX.find(attrs)?.groupValues?.get(1))
        located.add(LocatedMedia(videoMatch.range.first, ThreadsMediaEntry(kind = "video", url = url, poster = poster)))
    }

    for (imgMatch in IMG_TAG_REGEX.findAll(postHtml)) {
        val attrs = imgMatch.groupValues[1]
        val url = threadsMediaUrl(SRC_ATTR_REGEX.find(attrs)?.groupValues?.get(1)) ?: continue
        val parsed = url.toHttpUrlOrNull() ?: continue
        if (!THREADS_IMAGE_PATH_REGEX.containsMatchIn(parsed.encodedPath)) continue
        located.add(LocatedMedia(imgMatch.range.first, ThreadsMediaEntry(kind = "image", url = url)))
    }

    for (item in located.sortedBy { it.offset }) {
        if (seen.add(item.entry.url)) {
            media.add(item.entry)
        }
    }

    val bodyRaw = BODY_TEXT_CONTAINER_REGEX.find(postHtml)?.groupValues?.get(1)
    val text = bodyRaw?.let { raw ->
        decodeHtmlEntities(
            raw.replace(HTML_BR_P_REGEX, " ").replace(HTML_TAG_REGEX, ""),
        ).replace(Regex("""\s+"""), " ").trim().takeIf { it.isNotEmpty() }
    }

    return ThreadsEmbedResult(media = media, text = text)
}

class ThreadsExtractor(
    executor: MediaCommandExecutor,
    private val httpFetcher: HttpFetcher,
) : YtdlpBaseExtractor(executor) {

    override val id: String = "threads"
    override val label: String = "Threads"
    override val hosts: List<String> = THREADS_HOSTS

    override fun normalize(url: HttpUrl): HttpUrl =
        normalizeUrl(
            url.newBuilder()
                .scheme("https")
                .host("www.threads.com")
                .build(),
        )

    override fun strategiesWithRawCapture(
        url: HttpUrl,
        context: ExtractionExecutionContext,
        onRawJson: (String?) -> Unit,
    ): List<ExtractionStrategy> = listOf(
        ExtractionStrategy(
            id = "embed",
            label = "the public embed",
            run = { viaEmbed(url, context) },
        ),
        ExtractionStrategy(
            id = "ytdlp",
            label = "the extractor",
            run = { runExtractor(url, context, onRawJson).media },
        ),
    )

    private suspend fun viaEmbed(
        url: HttpUrl,
        context: ExtractionExecutionContext,
    ): ResolvedMedia {
        val ref = threadsPostRefFrom(url)
            ?: throw seraError(
                SeraErrorCode.UNSUPPORTED_SOURCE,
                message = "That does not look like a Threads post.",
                hint = "Use the link to a single post.",
                detail = "threads: no post code in ${url.encodedPath}",
            )
        val embedPath = if (ref.user != null) "/@${ref.user}/post/${ref.code}/embed" else "/t/${ref.code}/embed"
        val embedUrl = "https://www.threads.com$embedPath".toHttpUrl()
        val response = httpFetcher.fetchText(
            url = embedUrl,
            maxBytes = 2L * 1024L * 1024L,
            allowPrivateAddresses = context.runtimeConfig.allowPrivateAddresses,
            timeoutMs = context.resolveTimeoutMs,
            userAgent = THREADS_EMBED_AGENT,
            isCancelled = context.isCancelled,
        )
        val embed = parseThreadsEmbedHtml(response.body)
            ?: throw seraError(
                SeraErrorCode.UNSUPPORTED_SOURCE,
                message = "That post is not available.",
                hint = "It may have been deleted, or its author may have limited who can see it.",
                detail = "threads: the embed showed no post",
            )
        if (embed.media.isEmpty()) {
            throw seraError(
                SeraErrorCode.UNSUPPORTED_SOURCE,
                message = "That post has no media to download.",
                detail = "threads: the post has no photo or video",
            )
        }
        val items = embed.media.take(context.maxItemsPerJob).mapIndexed { index, entry ->
            if (entry.kind == "video") threadsVideoItem(entry, index) else threadsImageItem(entry, index)
        }
        val author = ref.user?.let { "@$it" }
        val text = nonEmpty(embed.text)
        val canonicalUrl = if (ref.user != null) {
            "https://www.threads.com/@${ref.user}/post/${ref.code}"
        } else {
            "https://www.threads.com/t/${ref.code}"
        }
        return ResolvedMedia(
            provider = id,
            providerLabel = label,
            url = canonicalUrl,
            type = if (items.size > 1) "collection" else "single",
            title = text?.let { truncateText(it, 200) } ?: "Post by ${author ?: "a Threads account"}",
            description = text?.let { truncateText(it, 500) },
            author = author?.take(200),
            authorUrl = author?.let { "https://www.threads.com/$it" },
            thumbnailUrl = items.firstOrNull()?.thumbnailUrl,
            items = items,
            metadata = mapOf(
                "source" to JsonPrimitive("embed"),
                "items" to JsonPrimitive(items.size.toString()),
            ),
        )
    }

    private fun threadsVideoItem(entry: ThreadsMediaEntry, index: Int): ResolvedItem {
        val parsed = entry.url.toHttpUrlOrNull()
        val sourceId = stableSourceId(parsed?.pathSegments?.lastOrNull { it.isNotEmpty() } ?: index.toString())
        val plans = listOf(
            ResolvedPlan(
                kind = "video",
                container = "mp4",
                label = "Original",
                detail = "MP4 \u00b7 as posted",
                requiresConversion = false,
                recommended = true,
                fetch = FetchPlan.Direct(url = entry.url),
            ),
            ResolvedPlan(
                kind = "audio",
                container = "mp3",
                label = "MP3",
                detail = "192 kbps \u00b7 extracted",
                audioBitrateKbps = 192.0,
                requiresConversion = true,
                recommended = false,
                fetch = FetchPlan.Direct(url = entry.url),
                convert = ConversionSpec.Audio(container = "mp3", bitrateKbps = 192),
            ),
        )
        return ResolvedItem(
            sourceId = sourceId,
            index = index,
            kind = "video",
            title = "Video ${index + 1}",
            thumbnailUrl = entry.poster,
            container = "mp4",
            plans = ensureRecommendations(plans),
        )
    }

    private fun threadsImageItem(entry: ThreadsMediaEntry, index: Int): ResolvedItem {
        val parsed = entry.url.toHttpUrlOrNull()
        val sourceId = stableSourceId(parsed?.pathSegments?.lastOrNull { it.isNotEmpty() } ?: index.toString())
        val ext = parsed?.let { urlExtension(it) } ?: "jpg"
        val container = normalizeContainer(ext, "jpg")
        return ResolvedItem(
            sourceId = sourceId,
            index = index,
            kind = "image",
            title = "Image ${index + 1}",
            thumbnailUrl = entry.url,
            container = container,
            plans = ensureRecommendations(
                listOf(
                    ResolvedPlan(
                        kind = "image",
                        container = container,
                        label = "Original",
                        detail = "${container.uppercase()} \u00b7 as posted",
                        requiresConversion = false,
                        recommended = true,
                        fetch = FetchPlan.Direct(url = entry.url),
                    ),
                ),
            ),
        )
    }
}
