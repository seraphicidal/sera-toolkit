package dev.sera.node.extractor

import dev.sera.node.model.ConversionSpec
import dev.sera.node.model.FetchPlan
import dev.sera.node.model.ResolvedItem
import dev.sera.node.model.ResolvedMedia
import dev.sera.node.model.ResolvedPlan
import dev.sera.node.model.SeraJson
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

private const val YOUTUBE_POST_MAX_HTML_BYTES = 4L * 1024L * 1024L
private const val HEAD_PROBE_CONCURRENCY = 6
private const val MAX_WALK_DEPTH = 48
private const val MAX_SHARED_DEPTH = 4

private val YOUTUBE_POST_ID_REGEX = Regex("""^[A-Za-z0-9_-]{6,128}$""")
private val YOUTUBE_VIDEO_ID_REGEX = Regex("""^[A-Za-z0-9_-]{11}$""")
private val YOUTUBE_PLAYLIST_ID_REGEX = Regex("""^[A-Za-z0-9_-]{6,128}$""")
private val YOUTUBE_MEDIA_HOSTS = listOf("ggpht.com", "googleusercontent.com", "ytimg.com")
private val GOOGLE_IMAGE_HOSTS = listOf("ggpht.com", "googleusercontent.com")
private val CHANNEL_PREFIX_SEGMENTS = setOf("channel", "c", "user")
private val POST_TAB_SEGMENTS = setOf("community", "posts")
private val ANIMATED_WEBP_FLAG_REGEX = Regex("""(?:^|-)rwa(?:$|-)""", RegexOption.IGNORE_CASE)
private val YT_INITIAL_DATA_ASSIGNMENT_REGEX = Regex(
    """(?:var\s+ytInitialData|window\s*\[\s*["']ytInitialData["']\s*\]|ytInitialData)\s*=\s*""",
)
private val JS_UNESCAPE_REGEX = Regex("""\\(?:x([0-9a-fA-F]{2})|u([0-9a-fA-F]{4})|(['"\\nrtbfv]))""")
private val INLINE_URL_REGEX = Regex("""https?://[^\s<>"']+""", RegexOption.IGNORE_CASE)
private val YOUTUBE_WATCH_PREFIXES = setOf("shorts", "live", "embed", "v")
private val YOUTUBE_LINK_HOSTS = listOf("youtube.com", "youtube-nocookie.com", "music.youtube.com")

const val YOUTUBE_POST_USER_AGENT =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

val YOUTUBE_POST_REQUEST_HEADERS: Map<String, String> = mapOf(
    "Accept-Language" to "en-US,en;q=0.9",
    "Cookie" to "SOCS=CAESHAgBEhJnd3NfMjAyMzA4MTAtMF9SQzIaAmVuIAEaBgiAo_CmBg",
)

sealed interface YoutubeCommunityTarget {
    data class Post(val postId: String) : YoutubeCommunityTarget
    data class ChannelPosts(val url: HttpUrl) : YoutubeCommunityTarget
    data object InvalidPost : YoutubeCommunityTarget
}

data class ParsedPostImage(
    val fullUrl: String,
    val fallbackUrl: String,
    val previewUrl: String,
    val animatedWebpUrl: String? = null,
    val isAnimatedHint: Boolean = false,
    val label: String? = null,
    val width: Int? = null,
    val height: Int? = null,
)

data class ParsedYoutubePost(
    val postId: String? = null,
    val author: String? = null,
    val authorUrl: String? = null,
    val text: String? = null,
    val sponsorsOnly: Boolean = false,
    val attachmentKind: String = "text",
    val images: List<ParsedPostImage> = emptyList(),
    val videoId: String? = null,
    val videoTitle: String? = null,
    val playlistId: String? = null,
    val playlistTitle: String? = null,
    val linkedVideoId: String? = null,
    val linkedPlaylistId: String? = null,
)

data class ParsedCommunityPage(
    val posts: List<ParsedYoutubePost>,
    val alerts: List<String>,
    val channelTitle: String? = null,
    val channelUrl: String? = null,
)

data class ParsedGoogleImageUrls(
    val fullUrl: String,
    val fallbackUrl: String,
    val animatedWebpUrl: String? = null,
    val isAnimatedHint: Boolean = false,
)

private data class ThumbnailCandidate(
    val url: String,
    val width: Int? = null,
    val height: Int? = null,
)

private data class YoutubeLinkTarget(
    val videoId: String? = null,
    val playlistId: String? = null,
)

private data class IndexedImageEntry(
    val image: ParsedPostImage,
    val postId: String? = null,
)

private fun JsonElement?.asObj(): JsonObject? = this as? JsonObject

private fun JsonElement?.asArr(): JsonArray = (this as? JsonArray) ?: JsonArray(emptyList())

private fun JsonElement?.asNonEmptyStr(): String? =
    (this as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.takeIf { it.isNotEmpty() }

private fun JsonElement?.asPositiveInt(): Int? =
    (this as? JsonPrimitive)?.intOrNull?.takeIf { it > 0 }

private fun extractText(node: JsonElement?): String? {
    if (node == null) return null
    if (node is JsonPrimitive && node.isString) return nonEmpty(node.contentOrNull)
    val obj = node.asObj() ?: return null
    val simple = obj["simpleText"].asNonEmptyStr()
    if (simple != null) return nonEmpty(simple)
    val runs = obj["runs"].asArr()
    if (runs.isNotEmpty()) {
        val joined = runs.joinToString("") { it.asObj()?.get("text").asNonEmptyStr().orEmpty() }.trim()
        if (joined.isNotEmpty()) return joined
    }
    val content = obj["content"].asNonEmptyStr()
    if (content != null) return nonEmpty(content)
    return null
}

private fun isValidPostId(value: String?): Boolean =
    value != null && YOUTUBE_POST_ID_REGEX.matches(value)

private fun isValidVideoId(value: String?): Boolean =
    value != null && YOUTUBE_VIDEO_ID_REGEX.matches(value)

private fun isValidPlaylistId(value: String?): Boolean =
    value != null && YOUTUBE_PLAYLIST_ID_REGEX.matches(value)

private fun isChannelTabSegments(segments: List<String>): Boolean {
    if (segments.size < 2) return false
    val last = segments.last().lowercase()
    if (last !in POST_TAB_SEGMENTS) return false
    if (segments.size == 2) {
        return segments[0].startsWith("@") && segments[0].length > 1
    }
    if (segments.size == 3) {
        return segments[0].lowercase() in CHANNEL_PREFIX_SEGMENTS && segments[1].isNotEmpty()
    }
    return false
}

fun parseYoutubeCommunityUrl(url: HttpUrl): YoutubeCommunityTarget? {
    val segments = url.pathSegments.filter { it.isNotEmpty() }
    if (segments.isEmpty()) return null

    if (segments[0].equals("post", ignoreCase = true)) {
        val candidate = segments.getOrNull(1)
        return if (isValidPostId(candidate)) {
            YoutubeCommunityTarget.Post(candidate!!)
        } else {
            YoutubeCommunityTarget.InvalidPost
        }
    }

    val lastLower = segments.last().lowercase()
    if (lastLower in POST_TAB_SEGMENTS) {
        val lb = url.queryParameter("lb")?.trim()
        if (isValidPostId(lb)) {
            return YoutubeCommunityTarget.Post(lb!!)
        }
        if (isChannelTabSegments(segments)) {
            val builder = HttpUrl.Builder()
                .scheme("https")
                .host("www.youtube.com")
            for (segment in segments.dropLast(1)) {
                builder.addPathSegment(segment)
            }
            builder.addPathSegment(lastLower)
            return YoutubeCommunityTarget.ChannelPosts(builder.build())
        }
    }

    return null
}

fun normalizeYoutubeCommunityUrl(url: HttpUrl): HttpUrl? {
    val target = parseYoutubeCommunityUrl(url) ?: return null
    return when (target) {
        is YoutubeCommunityTarget.Post -> HttpUrl.Builder()
            .scheme("https")
            .host("www.youtube.com")
            .addPathSegment("post")
            .addPathSegment(target.postId)
            .build()

        is YoutubeCommunityTarget.ChannelPosts -> target.url
        YoutubeCommunityTarget.InvalidPost -> HttpUrl.Builder()
            .scheme("https")
            .host("www.youtube.com")
            .addPathSegment("post")
            .build()
    }
}

private fun unescapeSingleQuotedJsString(raw: String): String =
    JS_UNESCAPE_REGEX.replace(raw) { m ->
        val hex = m.groupValues[1]
        val uni = m.groupValues[2]
        val esc = m.groupValues[3]
        when {
            hex.isNotEmpty() -> hex.toInt(16).toChar().toString()
            uni.isNotEmpty() -> uni.toInt(16).toChar().toString()
            esc == "n" -> "\n"
            esc == "r" -> "\r"
            esc == "t" -> "\t"
            esc == "b" -> "\b"
            esc == "f" -> "\u000C"
            esc == "v" -> "\u000B"
            esc == "'" || esc == "\"" || esc == "\\" -> esc
            else -> m.value
        }
    }

private fun extractBalancedJsonObject(source: String, openBraceIndex: Int): String? {
    if (openBraceIndex >= source.length || source[openBraceIndex] != '{') return null
    var depth = 0
    var inString = false
    var escaped = false

    for (i in openBraceIndex until source.length) {
        val ch = source[i]
        if (inString) {
            if (escaped) {
                escaped = false
            } else if (ch == '\\') {
                escaped = true
            } else if (ch == '"') {
                inString = false
            }
            continue
        }
        when (ch) {
            '"' -> inString = true
            '{' -> depth += 1
            '}' -> {
                depth -= 1
                if (depth == 0) {
                    return source.substring(openBraceIndex, i + 1)
                }
            }
        }
    }
    return null
}

private fun extractSingleQuotedString(source: String, openQuoteIndex: Int): String? {
    if (openQuoteIndex >= source.length || source[openQuoteIndex] != '\'') return null
    var escaped = false
    for (i in openQuoteIndex + 1 until source.length) {
        val ch = source[i]
        if (escaped) {
            escaped = false
            continue
        }
        if (ch == '\\') {
            escaped = true
        } else if (ch == '\'') {
            return source.substring(openQuoteIndex + 1, i)
        }
    }
    return null
}

fun extractYtInitialData(html: String): JsonObject? {
    for (match in YT_INITIAL_DATA_ASSIGNMENT_REGEX.findAll(html)) {
        var idx = match.range.last + 1
        while (idx < html.length && html[idx].isWhitespace()) idx += 1
        if (idx >= html.length) continue
        when (html[idx]) {
            '{' -> {
                val jsonText = extractBalancedJsonObject(html, idx) ?: continue
                val parsed = runCatching { SeraJson.parseToJsonElement(jsonText).asObj() }.getOrNull()
                if (parsed != null) return parsed
            }

            '\'' -> {
                val encoded = extractSingleQuotedString(html, idx) ?: continue
                val decoded = unescapeSingleQuotedJsString(encoded)
                val parsed = runCatching { SeraJson.parseToJsonElement(decoded).asObj() }.getOrNull()
                if (parsed != null) return parsed
            }
        }
    }
    return null
}

fun parseGoogleImageUrl(raw: String): ParsedGoogleImageUrls? {
    val trimmed = raw.trim()
    if (trimmed.isEmpty()) return null
    val candidate = if (trimmed.startsWith("//")) "https:$trimmed" else trimmed
    val parsed = candidate.toHttpUrlOrNull() ?: return null

    if (
        parsed.scheme != "https" ||
        parsed.encodedUsername.isNotEmpty() ||
        parsed.encodedPassword.isNotEmpty() ||
        parsed.port != 443 ||
        !hostMatchesAny(parsed.host.lowercase(), YOUTUBE_MEDIA_HOSTS)
    ) {
        return null
    }

    val fallbackUrl = parsed.toString()
    if (!hostMatchesAny(parsed.host.lowercase(), GOOGLE_IMAGE_HOSTS)) {
        return ParsedGoogleImageUrls(fullUrl = fallbackUrl, fallbackUrl = fallbackUrl)
    }

    val encodedPath = parsed.encodedPath
    val slashIdx = encodedPath.lastIndexOf('/')
    val eqIdx = encodedPath.indexOf('=', startIndex = slashIdx + 1)
    if (eqIdx <= slashIdx + 1) {
        return ParsedGoogleImageUrls(fullUrl = fallbackUrl, fallbackUrl = fallbackUrl)
    }

    val params = encodedPath.substring(eqIdx + 1)
    val basePath = encodedPath.substring(0, eqIdx)
    val origin = "${parsed.scheme}://${parsed.host}"
    val isAnimatedHint = ANIMATED_WEBP_FLAG_REGEX.containsMatchIn(params)

    return ParsedGoogleImageUrls(
        fullUrl = "$origin$basePath=s0",
        fallbackUrl = fallbackUrl,
        animatedWebpUrl = "$origin$basePath=s0-rwa",
        isAnimatedHint = isAnimatedHint,
    )
}

private fun readThumbnailCandidates(container: JsonElement?): List<ThumbnailCandidate> {
    val obj = container.asObj() ?: return emptyList()
    val rawList = obj["thumbnails"]?.asArr()?.takeIf { it.isNotEmpty() } ?: obj["sources"].asArr()
    val out = ArrayList<ThumbnailCandidate>(rawList.size)
    for (entry in rawList) {
        val item = entry.asObj() ?: continue
        val url = item["url"].asNonEmptyStr() ?: continue
        out.add(
            ThumbnailCandidate(
                url = url,
                width = item["width"].asPositiveInt(),
                height = item["height"].asPositiveInt(),
            ),
        )
    }
    return out
}

private fun pickPreviewThumbnail(candidates: List<ThumbnailCandidate>): String? {
    if (candidates.isEmpty()) return null
    val sorted = candidates.sortedBy { (it.width ?: 0).toLong() * (it.height ?: 0).toLong() }
    val medium = sorted.firstOrNull { (it.width ?: 0) in 400..800 }
    val picked = medium ?: sorted.firstOrNull { (it.width ?: 0) >= 288 } ?: sorted.last()
    return parseGoogleImageUrl(picked.url)?.fallbackUrl
}

private fun buildParsedImage(
    imageNode: JsonElement?,
    label: String? = null,
): ParsedPostImage? {
    val candidates = readThumbnailCandidates(imageNode)
    if (candidates.isEmpty()) return null

    var best = candidates[0]
    var bestArea = (best.width ?: 0).toLong() * (best.height ?: 0).toLong()
    for (entry in candidates) {
        val area = (entry.width ?: 0).toLong() * (entry.height ?: 0).toLong()
        if (area >= bestArea) {
            best = entry
            bestArea = area
        }
    }

    val parsedUrls = parseGoogleImageUrl(best.url) ?: return null
    val previewUrl = pickPreviewThumbnail(candidates) ?: parsedUrls.fallbackUrl

    return ParsedPostImage(
        fullUrl = parsedUrls.fullUrl,
        fallbackUrl = parsedUrls.fallbackUrl,
        previewUrl = previewUrl,
        animatedWebpUrl = parsedUrls.animatedWebpUrl,
        isAnimatedHint = parsedUrls.isAnimatedHint,
        label = label,
        width = best.width,
        height = best.height,
    )
}

private fun extractAuthorUrl(post: JsonObject): String? {
    val endpoint = post["authorEndpoint"].asObj()
    val browse = endpoint?.get("browseEndpoint").asObj()
    val cmd = endpoint?.get("commandMetadata").asObj()?.get("webCommandMetadata").asObj()
    val relative = browse?.get("canonicalBaseUrl").asNonEmptyStr() ?: cmd?.get("url").asNonEmptyStr()
    if (relative != null && relative.startsWith("/") && !relative.startsWith("//")) {
        return "https://www.youtube.com$relative"
    }
    for (run in post["authorText"].asObj()?.get("runs").asArr()) {
        val nav = run.asObj()?.get("navigationEndpoint").asObj() ?: continue
        val navBrowse = nav["browseEndpoint"].asObj()
        val navCmd = nav["commandMetadata"].asObj()?.get("webCommandMetadata").asObj()
        val rel = navBrowse?.get("canonicalBaseUrl").asNonEmptyStr() ?: navCmd?.get("url").asNonEmptyStr()
        if (rel != null && rel.startsWith("/") && !rel.startsWith("//")) {
            return "https://www.youtube.com$rel"
        }
    }
    return null
}

private fun unwrapYoutubeRedirect(raw: String): String {
    val base = "https://www.youtube.com".toHttpUrlOrNull() ?: return raw
    val resolved = base.resolve(raw) ?: return raw
    if (hostMatchesAny(resolved.host.lowercase(), listOf("youtube.com")) && resolved.encodedPath == "/redirect") {
        val target = resolved.queryParameter("q")
        if (!target.isNullOrBlank()) return target
    }
    return raw
}

private fun extractYoutubeLinkTarget(rawUrl: String): YoutubeLinkTarget {
    val unwrapped = unwrapYoutubeRedirect(rawUrl.trim())
    val base = "https://www.youtube.com".toHttpUrlOrNull() ?: return YoutubeLinkTarget()
    val parsed = unwrapped.toHttpUrlOrNull() ?: base.resolve(unwrapped) ?: return YoutubeLinkTarget()
    val host = parsed.host.lowercase().removePrefix("www.")
    if (host == "youtu.be") {
        val id = parsed.pathSegments.firstOrNull { it.isNotEmpty() }
        if (isValidVideoId(id)) return YoutubeLinkTarget(videoId = id)
        return YoutubeLinkTarget()
    }
    if (!hostMatchesAny(host, YOUTUBE_LINK_HOSTS)) {
        return YoutubeLinkTarget()
    }
    val segments = parsed.pathSegments.filter { it.isNotEmpty() }
    val first = segments.firstOrNull()?.lowercase()
    if (first == "watch") {
        val v = parsed.queryParameter("v")
        if (isValidVideoId(v)) return YoutubeLinkTarget(videoId = v)
    }
    if (first != null && first in YOUTUBE_WATCH_PREFIXES && isValidVideoId(segments.getOrNull(1))) {
        return YoutubeLinkTarget(videoId = segments[1])
    }
    if (first == "playlist") {
        val list = parsed.queryParameter("list")
        if (isValidPlaylistId(list)) return YoutubeLinkTarget(playlistId = list)
    }
    return YoutubeLinkTarget()
}

private fun extractLinksFromTextNode(node: JsonElement?): YoutubeLinkTarget {
    val obj = node.asObj() ?: return YoutubeLinkTarget()
    var videoId: String? = null
    var playlistId: String? = null

    for (rawRun in obj["runs"].asArr()) {
        val run = rawRun.asObj() ?: continue
        val nav = run["navigationEndpoint"].asObj()
        if (nav != null) {
            val watchId = nav["watchEndpoint"].asObj()?.get("videoId").asNonEmptyStr()
            if (videoId == null && isValidVideoId(watchId)) videoId = watchId

            val reelId = nav["reelWatchEndpoint"].asObj()?.get("videoId").asNonEmptyStr()
            if (videoId == null && isValidVideoId(reelId)) videoId = reelId

            val watchList = nav["watchEndpoint"].asObj()?.get("playlistId").asNonEmptyStr()
            if (playlistId == null && isValidPlaylistId(watchList)) playlistId = watchList

            val browseId = nav["browseEndpoint"].asObj()?.get("browseId").asNonEmptyStr()
            if (playlistId == null && browseId != null && browseId.startsWith("VL")) {
                val stripped = browseId.substring(2)
                if (isValidPlaylistId(stripped)) playlistId = stripped
            }

            val urlEndpoint = nav["urlEndpoint"].asObj()?.get("url").asNonEmptyStr()
            if (urlEndpoint != null) {
                val found = extractYoutubeLinkTarget(urlEndpoint)
                if (videoId == null && found.videoId != null) videoId = found.videoId
                if (playlistId == null && found.playlistId != null) playlistId = found.playlistId
            }

            val cmdUrl = nav["commandMetadata"].asObj()?.get("webCommandMetadata").asObj()?.get("url").asNonEmptyStr()
            if (cmdUrl != null) {
                val found = extractYoutubeLinkTarget(cmdUrl)
                if (videoId == null && found.videoId != null) videoId = found.videoId
                if (playlistId == null && found.playlistId != null) playlistId = found.playlistId
            }
        }

        val text = run["text"].asNonEmptyStr()
        if (text != null && text.contains("youtu", ignoreCase = true)) {
            val urlMatch = INLINE_URL_REGEX.find(text)?.value
            if (urlMatch != null) {
                val found = extractYoutubeLinkTarget(urlMatch)
                if (videoId == null && found.videoId != null) videoId = found.videoId
                if (playlistId == null && found.playlistId != null) playlistId = found.playlistId
            }
        }
    }

    return YoutubeLinkTarget(videoId = videoId, playlistId = playlistId)
}

private fun extractVideoFromAttachment(attachment: JsonObject): Pair<String, String?>? {
    val candidates = listOf(
        attachment["videoRenderer"].asObj(),
        attachment["reelItemRenderer"].asObj(),
        attachment["videoWithContextRenderer"].asObj(),
        attachment["compactVideoRenderer"].asObj(),
    )
    for (renderer in candidates) {
        if (renderer == null) continue
        val directId = renderer["videoId"].asNonEmptyStr()
        val nav = renderer["navigationEndpoint"].asObj()
        val navId = nav?.get("watchEndpoint").asObj()?.get("videoId").asNonEmptyStr()
            ?: nav?.get("reelWatchEndpoint").asObj()?.get("videoId").asNonEmptyStr()
        val id = directId ?: navId
        if (isValidVideoId(id)) {
            val title = extractText(renderer["title"]) ?: extractText(renderer["headline"])
            return id!! to title
        }
    }

    val shortsLockup = attachment["shortsLockupViewModel"].asObj()
    if (shortsLockup != null) {
        val inner = shortsLockup["onTap"].asObj()?.get("innertubeCommand").asObj()
        val reelId = inner?.get("reelWatchEndpoint").asObj()?.get("videoId").asNonEmptyStr()
        val watchId = inner?.get("watchEndpoint").asObj()?.get("videoId").asNonEmptyStr()
        val entityId = shortsLockup["entityId"].asNonEmptyStr()?.removePrefix("shorts-shelf-item-")
        val id = reelId ?: watchId ?: entityId
        if (isValidVideoId(id)) {
            val title = extractText(shortsLockup["overlayMetadata"].asObj()?.get("primaryText"))
                ?: shortsLockup["accessibilityText"].asNonEmptyStr()
            return id!! to title
        }
    }

    val lockup = attachment["lockupViewModel"].asObj()
    if (lockup != null) {
        val contentType = lockup["contentType"].asNonEmptyStr()
        if (contentType != "LOCKUP_CONTENT_TYPE_PLAYLIST") {
            val contentId = lockup["contentId"].asNonEmptyStr()
            val inner = lockup["rendererContext"].asObj()
                ?.get("commandContext").asObj()
                ?.get("onTap").asObj()
                ?.get("innertubeCommand").asObj()
            val navId = inner?.get("watchEndpoint").asObj()?.get("videoId").asNonEmptyStr()
                ?: inner?.get("reelWatchEndpoint").asObj()?.get("videoId").asNonEmptyStr()
            val id = navId ?: contentId
            if (isValidVideoId(id)) {
                val title = extractText(
                    lockup["metadata"].asObj()?.get("lockupMetadataViewModel").asObj()?.get("title"),
                )
                return id!! to title
            }
        }
    }

    return null
}

private fun extractPlaylistFromAttachment(attachment: JsonObject): Pair<String, String?>? {
    val playlistRenderer = attachment["playlistRenderer"].asObj()
    if (playlistRenderer != null) {
        val directId = playlistRenderer["playlistId"].asNonEmptyStr()
        val nav = playlistRenderer["navigationEndpoint"].asObj()
        val watchList = nav?.get("watchEndpoint").asObj()?.get("playlistId").asNonEmptyStr()
        val browseId = nav?.get("browseEndpoint").asObj()?.get("browseId").asNonEmptyStr()
        val browseList = browseId?.takeIf { it.startsWith("VL") }?.substring(2)
        val id = directId ?: watchList ?: browseList
        if (isValidPlaylistId(id)) {
            return id!! to extractText(playlistRenderer["title"])
        }
    }

    val lockup = attachment["lockupViewModel"].asObj()
    if (lockup != null) {
        val contentType = lockup["contentType"].asNonEmptyStr()
        val inner = lockup["rendererContext"].asObj()
            ?.get("commandContext").asObj()
            ?.get("onTap").asObj()
            ?.get("innertubeCommand").asObj()
        val watchList = inner?.get("watchEndpoint").asObj()?.get("playlistId").asNonEmptyStr()
        val browseId = inner?.get("browseEndpoint").asObj()?.get("browseId").asNonEmptyStr()
        val browseList = browseId?.takeIf { it.startsWith("VL") }?.substring(2)
        val contentId = if (contentType == "LOCKUP_CONTENT_TYPE_PLAYLIST") lockup["contentId"].asNonEmptyStr() else null
        val id = watchList ?: browseList ?: contentId
        if (isValidPlaylistId(id)) {
            val title = extractText(
                lockup["metadata"].asObj()?.get("lockupMetadataViewModel").asObj()?.get("title"),
            )
            return id!! to title
        }
    }

    return null
}

private fun parseBackstagePost(
    post: JsonObject,
    fallbackPostId: String? = null,
    fallbackAuthor: String? = null,
    fallbackAuthorUrl: String? = null,
    fallbackText: String? = null,
): ParsedYoutubePost {
    val postId = post["postId"].asNonEmptyStr() ?: fallbackPostId
    val author = extractText(post["authorText"]) ?: fallbackAuthor
    val authorUrl = extractAuthorUrl(post) ?: fallbackAuthorUrl
    val text = extractText(post["contentText"]) ?: fallbackText
    val sponsorsOnly = post["sponsorsOnlyBadge"] != null
    val attachment = post["backstageAttachment"].asObj()

    val images = ArrayList<ParsedPostImage>()
    var attachmentKind = "text"
    var videoId: String? = null
    var videoTitle: String? = null
    var playlistId: String? = null
    var playlistTitle: String? = null

    if (attachment != null) {
        val multiImage = attachment["postMultiImageRenderer"].asObj()
        if (multiImage != null) {
            val entries = multiImage["images"]?.asArr()?.takeIf { it.isNotEmpty() } ?: multiImage["items"].asArr()
            for (entry in entries) {
                val entryObj = entry.asObj() ?: continue
                val imageRenderer = entryObj["backstageImageRenderer"].asObj() ?: entryObj
                val parsed = buildParsedImage(imageRenderer["image"])
                if (parsed != null) images.add(parsed)
            }
            if (images.isNotEmpty()) {
                attachmentKind = if (images.size > 1) "carousel" else "image"
            }
        }

        val singleImage = attachment["backstageImageRenderer"].asObj()
        if (singleImage != null && images.isEmpty()) {
            val parsed = buildParsedImage(singleImage["image"])
            if (parsed != null) {
                images.add(parsed)
                attachmentKind = "image"
            }
        }

        val poll = attachment["pollRenderer"].asObj()
        if (poll != null && images.isEmpty()) {
            poll["choices"].asArr().forEachIndexed { idx, rawChoice ->
                val choice = rawChoice.asObj() ?: return@forEachIndexed
                val image = choice["image"] ?: return@forEachIndexed
                val choiceText = extractText(choice["text"]) ?: "Choice ${idx + 1}"
                val parsed = buildParsedImage(image, choiceText)
                if (parsed != null) images.add(parsed)
            }
            attachmentKind = if (images.isNotEmpty()) "image-poll" else "poll"
        }

        val quiz = attachment["quizRenderer"].asObj()
        if (quiz != null && images.isEmpty()) {
            quiz["choices"].asArr().forEachIndexed { idx, rawChoice ->
                val choice = rawChoice.asObj() ?: return@forEachIndexed
                val image = choice["image"] ?: return@forEachIndexed
                val choiceText = extractText(choice["text"]) ?: "Choice ${idx + 1}"
                val parsed = buildParsedImage(image, choiceText)
                if (parsed != null) images.add(parsed)
            }
            attachmentKind = if (images.isNotEmpty()) "image-quiz" else "quiz"
        }

        if (images.isEmpty()) {
            val video = extractVideoFromAttachment(attachment)
            if (video != null) {
                videoId = video.first
                videoTitle = video.second
                attachmentKind = "video"
            }
        }

        if (images.isEmpty() && videoId == null) {
            val playlist = extractPlaylistFromAttachment(attachment)
            if (playlist != null) {
                playlistId = playlist.first
                playlistTitle = playlist.second
                attachmentKind = "playlist"
            }
        }
    }

    val textLinks = extractLinksFromTextNode(post["contentText"])

    return ParsedYoutubePost(
        postId = postId,
        author = author,
        authorUrl = authorUrl,
        text = text,
        sponsorsOnly = sponsorsOnly,
        attachmentKind = attachmentKind,
        images = images,
        videoId = videoId,
        videoTitle = videoTitle,
        playlistId = playlistId,
        playlistTitle = playlistTitle,
        linkedVideoId = textLinks.videoId,
        linkedPlaylistId = textLinks.playlistId,
    )
}

private fun parseSharedPost(shared: JsonObject, depth: Int = 0): ParsedYoutubePost? {
    if (depth > MAX_SHARED_DEPTH) return null
    val outerPostId = shared["postId"].asNonEmptyStr()
    val outerAuthor = extractText(shared["displayName"]) ?: extractText(shared["authorText"])
    val outerAuthorUrl = extractAuthorUrl(shared)
    val outerText = extractText(shared["content"]) ?: extractText(shared["contentText"])
    val outerLinks = extractLinksFromTextNode(shared["content"] ?: shared["contentText"])
    val original = shared["originalPost"].asObj()

    val innerBackstage = original?.get("backstagePostRenderer").asObj()
    if (innerBackstage != null) {
        val parsed = parseBackstagePost(
            post = innerBackstage,
            fallbackPostId = outerPostId,
            fallbackAuthor = outerAuthor,
            fallbackAuthorUrl = outerAuthorUrl,
            fallbackText = outerText,
        )
        return parsed.copy(
            postId = outerPostId ?: parsed.postId,
            author = outerAuthor ?: parsed.author,
            authorUrl = outerAuthorUrl ?: parsed.authorUrl,
            text = parsed.text ?: outerText,
            linkedVideoId = parsed.linkedVideoId ?: outerLinks.videoId,
            linkedPlaylistId = parsed.linkedPlaylistId ?: outerLinks.playlistId,
            attachmentKind = if (parsed.attachmentKind == "text") "shared" else parsed.attachmentKind,
        )
    }

    val innerShared = original?.get("sharedPostRenderer").asObj()
    if (innerShared != null) {
        val nested = parseSharedPost(innerShared, depth + 1)
        if (nested != null) {
            return nested.copy(
                postId = outerPostId ?: nested.postId,
                author = outerAuthor ?: nested.author,
                authorUrl = outerAuthorUrl ?: nested.authorUrl,
                text = nested.text ?: outerText,
            )
        }
    }

    return ParsedYoutubePost(
        postId = outerPostId,
        author = outerAuthor,
        authorUrl = outerAuthorUrl,
        text = outerText,
        sponsorsOnly = shared["sponsorsOnlyBadge"] != null,
        attachmentKind = "shared",
        linkedVideoId = outerLinks.videoId,
        linkedPlaylistId = outerLinks.playlistId,
    )
}

fun extractCommunityPosts(data: JsonObject): ParsedCommunityPage {
    val posts = ArrayList<ParsedYoutubePost>()
    val seenIds = HashSet<String>()
    val alerts = ArrayList<String>()

    val channelMeta = data["metadata"].asObj()?.get("channelMetadataRenderer").asObj()
    val channelTitle = channelMeta?.get("title").asNonEmptyStr()
    val rawChannelUrl = channelMeta?.get("channelUrl").asNonEmptyStr()
    val channelUrl = rawChannelUrl?.toHttpUrlOrNull()?.takeIf {
        it.scheme == "https" && hostMatchesAny(it.host.lowercase(), listOf("youtube.com"))
    }?.toString()

    fun pushPost(parsed: ParsedYoutubePost?) {
        if (parsed == null) return
        val id = parsed.postId
        if (id != null && !seenIds.add(id)) return
        posts.add(parsed)
    }

    fun walk(node: JsonElement, depth: Int) {
        if (depth > MAX_WALK_DEPTH) return
        when (node) {
            is JsonArray -> {
                for (item in node) walk(item, depth + 1)
            }

            is JsonObject -> {
                val thread = node["backstagePostThreadRenderer"].asObj()
                if (thread != null) {
                    val postBox = thread["post"].asObj()
                    val shared = postBox?.get("sharedPostRenderer").asObj()
                    if (shared != null) {
                        pushPost(parseSharedPost(shared))
                    } else {
                        val backstage = postBox?.get("backstagePostRenderer").asObj()
                        if (backstage != null) pushPost(parseBackstagePost(backstage))
                    }
                    return
                }

                val shared = node["sharedPostRenderer"].asObj()
                if (shared != null) {
                    pushPost(parseSharedPost(shared))
                    return
                }

                val backstage = node["backstagePostRenderer"].asObj()
                if (backstage != null) {
                    pushPost(parseBackstagePost(backstage))
                    return
                }

                val alert = node["alertRenderer"].asObj() ?: node["alertWithButtonRenderer"].asObj()
                if (alert != null) {
                    extractText(alert["text"])?.let { alerts.add(it) }
                }

                for (value in node.values) {
                    walk(value, depth + 1)
                }
            }

            else -> Unit
        }
    }

    walk(data, 0)

    return ParsedCommunityPage(
        posts = posts,
        alerts = alerts,
        channelTitle = channelTitle,
        channelUrl = channelUrl,
    )
}

private fun classifyCommunityAlerts(alerts: List<String>): SeraException? {
    if (alerts.isEmpty()) return null
    val combined = alerts.joinToString(" | ")
    val lower = combined.lowercase()
    if (
        lower.contains("members-only") ||
        lower.contains("members only") ||
        lower.contains("join this channel") ||
        lower.contains("sponsor")
    ) {
        return seraError(
            SeraErrorCode.PRIVATE_CONTENT,
            message = "This YouTube post is only available to channel members.",
            detail = "youtube-post: $combined",
        )
    }
    if (
        lower.contains("unavailable") ||
        lower.contains("deleted") ||
        lower.contains("removed") ||
        lower.contains("does not exist") ||
        lower.contains("not found")
    ) {
        return seraError(
            SeraErrorCode.MEDIA_UNAVAILABLE,
            message = "This YouTube post is unavailable or has been deleted.",
            detail = "youtube-post: $combined",
        )
    }
    return null
}

private fun convertedGifVideoPlan(container: String, label: String, url: String): ResolvedPlan =
    ResolvedPlan(
        kind = "video",
        container = container,
        label = label,
        detail = "Converted from GIF \u00b7 ${if (container == "mp4") "H.264" else "VP9"}",
        requiresConversion = true,
        recommended = false,
        fetch = FetchPlan.Direct(url = url),
        convert = ConversionSpec.Video(container = container),
    )

private fun imageItemId(url: String, index: Int, postId: String?): String {
    val parsed = url.toHttpUrlOrNull()
    val segment = parsed?.pathSegments?.lastOrNull { it.isNotEmpty() }.orEmpty()
    val token = segment.substringBefore('=').take(32)
    val raw = if (token.isNotEmpty()) {
        if (postId != null) "$postId-$index-$token" else "$index-$token"
    } else {
        if (postId != null) "$postId-$index" else "post-item-$index"
    }
    return stableSourceId(raw)
}

private fun validateSafeHttpsUrl(raw: String?, allowPrivateAddresses: Boolean): String? {
    if (raw.isNullOrBlank()) return null
    val validated = validateProviderUrl(raw, allowPrivateAddresses = allowPrivateAddresses) ?: return null
    return validated.takeIf { it.startsWith("https://") }
}

private suspend fun resolveImageCandidate(
    image: ParsedPostImage,
    index: Int,
    httpFetcher: HttpFetcher,
    context: ExtractionExecutionContext,
    postId: String?,
): ResolvedItem? {
    val allowPrivate = context.runtimeConfig.allowPrivateAddresses
    val safeFull = validateSafeHttpsUrl(image.fullUrl, allowPrivate)
    val safeFallback = validateSafeHttpsUrl(image.fallbackUrl, allowPrivate)
    val primaryUrl = safeFull ?: safeFallback ?: return null
    val safePreview = validateSafeHttpsUrl(image.previewUrl, allowPrivate) ?: safeFallback ?: primaryUrl
    val safeAnimatedWebp = validateSafeHttpsUrl(image.animatedWebpUrl, allowPrivate)

    var downloadUrl = primaryUrl
    var contentType = ""
    var filesizeBytes: Long? = null

    try {
        val primaryParsed = primaryUrl.toHttpUrlOrNull()
        if (primaryParsed != null) {
            val head = httpFetcher.head(
                url = primaryParsed,
                allowPrivateAddresses = allowPrivate,
                timeoutMs = context.resolveTimeoutMs,
                userAgent = YOUTUBE_POST_USER_AGENT,
                isCancelled = context.isCancelled,
            )
            if (head.status in 200..299) {
                contentType = head.contentType?.substringBefore(';')?.trim()?.lowercase().orEmpty()
                filesizeBytes = head.contentLength?.takeIf { it > 0L }
            } else if (safeFallback != null && safeFallback != primaryUrl) {
                downloadUrl = safeFallback
                val fallbackParsed = safeFallback.toHttpUrlOrNull()
                if (fallbackParsed != null) {
                    val fallbackHead = httpFetcher.head(
                        url = fallbackParsed,
                        allowPrivateAddresses = allowPrivate,
                        timeoutMs = context.resolveTimeoutMs,
                        userAgent = YOUTUBE_POST_USER_AGENT,
                        isCancelled = context.isCancelled,
                    )
                    if (fallbackHead.status in 200..299) {
                        contentType = fallbackHead.contentType?.substringBefore(';')?.trim()?.lowercase().orEmpty()
                        filesizeBytes = fallbackHead.contentLength?.takeIf { it > 0L }
                    }
                }
            }
        }
    } catch (error: Throwable) {
        if (error is CancellationException) throw error
        if (error is SeraException && (
                error.code == SeraErrorCode.CANCELLED ||
                    error.code == SeraErrorCode.BLOCKED_ADDRESS
                )
        ) {
            throw error
        }
    }

    val ext = downloadUrl.toHttpUrlOrNull()?.let { urlExtension(it) }.orEmpty()
    val isRealGif = contentType == "image/gif" || (contentType.isEmpty() && image.isAnimatedHint)
    val isAnimatedWebp = contentType == "image/webp" && image.isAnimatedHint

    if (isRealGif) {
        val plans = ArrayList<ResolvedPlan>()
        plans.add(
            ResolvedPlan(
                kind = "gif",
                container = "gif",
                label = "Original",
                detail = joinDetail("GIF", filesizeBytes?.let { formatBytes(it.toDouble()) } ?: "animated"),
                filesizeBytes = filesizeBytes,
                requiresConversion = false,
                recommended = true,
                fetch = FetchPlan.Direct(url = downloadUrl),
            ),
        )
        if (safeAnimatedWebp != null && downloadUrl == safeFull) {
            plans.add(
                ResolvedPlan(
                    kind = "gif",
                    container = "webp",
                    label = "Animated WebP",
                    detail = "WEBP \u00b7 animated",
                    requiresConversion = false,
                    recommended = false,
                    fetch = FetchPlan.Direct(url = safeAnimatedWebp),
                ),
            )
        }
        plans.add(convertedGifVideoPlan("mp4", "MP4", downloadUrl))
        plans.add(convertedGifVideoPlan("webm", "WebM", downloadUrl))

        return ResolvedItem(
            sourceId = imageItemId(downloadUrl, index, postId),
            index = index,
            kind = "gif",
            title = image.label?.let { truncateText(it, 120) } ?: "GIF ${index + 1}",
            thumbnailUrl = safePreview,
            filesizeBytes = filesizeBytes,
            container = "gif",
            plans = ensureRecommendations(plans),
        )
    }

    if (isAnimatedWebp) {
        return ResolvedItem(
            sourceId = imageItemId(downloadUrl, index, postId),
            index = index,
            kind = "gif",
            title = image.label?.let { truncateText(it, 120) } ?: "Animation ${index + 1}",
            thumbnailUrl = safePreview,
            filesizeBytes = filesizeBytes,
            container = "webp",
            plans = ensureRecommendations(
                listOf(
                    ResolvedPlan(
                        kind = "gif",
                        container = "webp",
                        label = "Original",
                        detail = joinDetail("WEBP", filesizeBytes?.let { formatBytes(it.toDouble()) } ?: "animated"),
                        filesizeBytes = filesizeBytes,
                        requiresConversion = false,
                        recommended = true,
                        fetch = FetchPlan.Direct(url = downloadUrl),
                    ),
                ),
            ),
        )
    }

    val detected = normalizeDirectContainer(contentType, ext.ifEmpty { "jpg" })
    val container = if (detected == "bin") "jpg" else detected

    return ResolvedItem(
        sourceId = imageItemId(downloadUrl, index, postId),
        index = index,
        kind = "image",
        title = image.label?.let { truncateText(it, 120) } ?: "Image ${index + 1}",
        thumbnailUrl = safePreview,
        filesizeBytes = filesizeBytes,
        container = container,
        plans = ensureRecommendations(
            listOf(
                ResolvedPlan(
                    kind = "image",
                    container = container,
                    label = "Original",
                    detail = joinDetail(container.uppercase(), filesizeBytes?.let { formatBytes(it.toDouble()) }),
                    filesizeBytes = filesizeBytes,
                    requiresConversion = false,
                    recommended = true,
                    fetch = FetchPlan.Direct(url = downloadUrl),
                ),
            ),
        ),
    )
}

private suspend fun resolveImagesBounded(
    entries: List<IndexedImageEntry>,
    httpFetcher: HttpFetcher,
    context: ExtractionExecutionContext,
): List<ResolvedItem> = coroutineScope {
    val semaphore = Semaphore(HEAD_PROBE_CONCURRENCY)
    entries.mapIndexed { idx, entry ->
        async {
            semaphore.withPermit {
                resolveImageCandidate(entry.image, idx, httpFetcher, context, entry.postId)
            }
        }
    }.awaitAll()
        .filterNotNull()
        .mapIndexed { idx, item -> item.copy(index = idx) }
}

private fun attachExplicitYtdlpTarget(media: ResolvedMedia, fallbackTarget: String): ResolvedMedia =
    media.copy(
        items = media.items.map { item ->
            item.copy(
                plans = item.plans.map { plan ->
                    val ytdlp = plan.fetch as? FetchPlan.Ytdlp
                    if (ytdlp != null && ytdlp.target.isNullOrBlank()) {
                        plan.copy(fetch = ytdlp.copy(target = fallbackTarget))
                    } else {
                        plan
                    }
                },
            )
        },
    )

private suspend fun resolveSinglePost(
    url: HttpUrl,
    post: ParsedYoutubePost,
    httpFetcher: HttpFetcher,
    context: ExtractionExecutionContext,
    resolveYoutubeTarget: suspend (HttpUrl, ExtractionExecutionContext) -> ExtractorResolveResult,
): ExtractorResolveResult {
    if (post.images.isNotEmpty()) {
        val capped = post.images
            .take(context.maxItemsPerJob)
            .map { IndexedImageEntry(image = it, postId = post.postId) }
        val items = resolveImagesBounded(capped, httpFetcher, context)
        if (items.isEmpty()) {
            throw seraError(
                SeraErrorCode.MEDIA_UNAVAILABLE,
                message = "Could not read the media attached to this YouTube post.",
                detail = "youtube-post: no safe image candidates survived validation",
            )
        }
        val title = when {
            !post.text.isNullOrBlank() -> truncateText(post.text, 200)
            !post.author.isNullOrBlank() -> "Post by ${post.author}"
            else -> "YouTube post"
        }
        val meta = LinkedHashMap<String, JsonPrimitive>()
        meta["communityPost"] = JsonPrimitive(true)
        if (post.postId != null) meta["postId"] = JsonPrimitive(post.postId)
        meta["postType"] = JsonPrimitive(post.attachmentKind)

        return ExtractorResolveResult(
            media = ResolvedMedia(
                provider = "youtube",
                providerLabel = "YouTube",
                url = url.toString(),
                type = if (items.size > 1) "collection" else "single",
                title = title,
                description = post.text?.let { truncateText(it, 500) },
                author = post.author,
                authorUrl = post.authorUrl,
                thumbnailUrl = items.firstOrNull()?.thumbnailUrl,
                items = items,
                metadata = meta,
            ),
            rawInfoJson = null,
        )
    }

    val videoId = post.videoId ?: post.linkedVideoId
    if (videoId != null) {
        val watchUrl = HttpUrl.Builder()
            .scheme("https")
            .host("www.youtube.com")
            .addPathSegment("watch")
            .addQueryParameter("v", videoId)
            .build()
        val delegated = resolveYoutubeTarget(watchUrl, context)
        val targeted = attachExplicitYtdlpTarget(delegated.media, watchUrl.toString())
        val meta = LinkedHashMap<String, JsonPrimitive>()
        targeted.metadata?.let { meta.putAll(it) }
        meta["communityPost"] = JsonPrimitive(true)
        if (post.postId != null) meta["postId"] = JsonPrimitive(post.postId)
        meta["postType"] = JsonPrimitive(if (post.videoId != null) "video" else "linked-video")

        return delegated.copy(
            media = targeted.copy(
                url = url.toString(),
                description = targeted.description ?: post.text?.let { truncateText(it, 500) },
                metadata = meta,
            ),
        )
    }

    val playlistId = post.playlistId ?: post.linkedPlaylistId
    if (playlistId != null) {
        val playlistUrl = HttpUrl.Builder()
            .scheme("https")
            .host("www.youtube.com")
            .addPathSegment("playlist")
            .addQueryParameter("list", playlistId)
            .build()
        val delegated = resolveYoutubeTarget(playlistUrl, context)
        val targeted = attachExplicitYtdlpTarget(delegated.media, playlistUrl.toString())
        val meta = LinkedHashMap<String, JsonPrimitive>()
        targeted.metadata?.let { meta.putAll(it) }
        meta["communityPost"] = JsonPrimitive(true)
        if (post.postId != null) meta["postId"] = JsonPrimitive(post.postId)
        meta["postType"] = JsonPrimitive(if (post.playlistId != null) "playlist" else "linked-playlist")

        return delegated.copy(
            media = targeted.copy(
                url = url.toString(),
                description = targeted.description ?: post.text?.let { truncateText(it, 500) },
                metadata = meta,
            ),
        )
    }

    if (post.sponsorsOnly) {
        throw seraError(
            SeraErrorCode.PRIVATE_CONTENT,
            message = "This YouTube post is only available to channel members.",
            detail = "youtube-post: sponsors-only post ${post.postId.orEmpty()}".trim(),
        )
    }

    throw seraError(
        SeraErrorCode.MEDIA_UNAVAILABLE,
        message = "This YouTube post doesn't contain any downloadable media.",
        detail = "youtube-post: ${post.attachmentKind} post has no downloadable media",
    )
}

suspend fun resolveYoutubeCommunity(
    url: HttpUrl,
    target: YoutubeCommunityTarget,
    httpFetcher: HttpFetcher,
    context: ExtractionExecutionContext,
    resolveYoutubeTarget: suspend (HttpUrl, ExtractionExecutionContext) -> ExtractorResolveResult,
): ExtractorResolveResult {
    if (target is YoutubeCommunityTarget.InvalidPost) {
        throw seraError(
            SeraErrorCode.INVALID_URL,
            message = "That YouTube post link is missing a post ID.",
            detail = "youtube-post: invalid post path ${url.encodedPath}",
        )
    }

    if (context.allowDegraded) {
        throw seraError(
            SeraErrorCode.MEDIA_UNAVAILABLE,
            detail = "youtube-post: no degraded fallback available",
        )
    }

    val fetchUrl = when (target) {
        is YoutubeCommunityTarget.Post -> HttpUrl.Builder()
            .scheme("https")
            .host("www.youtube.com")
            .addPathSegment("post")
            .addPathSegment(target.postId)
            .build()

        is YoutubeCommunityTarget.ChannelPosts -> target.url
        YoutubeCommunityTarget.InvalidPost -> url
    }

    val response = httpFetcher.fetchText(
        url = fetchUrl,
        maxBytes = YOUTUBE_POST_MAX_HTML_BYTES,
        headers = YOUTUBE_POST_REQUEST_HEADERS,
        keepCookies = true,
        allowPrivateAddresses = context.runtimeConfig.allowPrivateAddresses,
        timeoutMs = context.resolveTimeoutMs,
        userAgent = YOUTUBE_POST_USER_AGENT,
        isCancelled = context.isCancelled,
    )

    if (response.url.lowercase().contains("consent.youtube.com")) {
        throw seraError(
            SeraErrorCode.SOURCE_BLOCKED,
            message = "YouTube asked for consent before showing this post.",
            detail = "youtube-post: redirected to ${response.url}",
        )
    }

    val data = extractYtInitialData(response.body) ?: throw seraError(
        SeraErrorCode.MEDIA_UNAVAILABLE,
        message = "Could not read this YouTube post.",
        detail = "youtube-post: ytInitialData missing from page",
    )

    val page = extractCommunityPosts(data)

    if (target is YoutubeCommunityTarget.Post) {
        val matched = page.posts.firstOrNull { it.postId == target.postId } ?: page.posts.firstOrNull()
        if (matched == null) {
            classifyCommunityAlerts(page.alerts)?.let { throw it }
            throw seraError(
                SeraErrorCode.MEDIA_UNAVAILABLE,
                message = "This YouTube post is unavailable or has been deleted.",
                detail = "youtube-post: no post renderer found for ${target.postId}",
            )
        }
        return resolveSinglePost(url, matched, httpFetcher, context, resolveYoutubeTarget)
    }

    if (page.posts.isEmpty()) {
        classifyCommunityAlerts(page.alerts)?.let { throw it }
        throw seraError(
            SeraErrorCode.MEDIA_UNAVAILABLE,
            message = "This YouTube channel has no downloadable community posts.",
            detail = "youtube-post: no posts on ${fetchUrl.encodedPath}",
        )
    }

    val maxItems = context.maxItemsPerJob
    val imageEntries = ArrayList<IndexedImageEntry>()
    for (post in page.posts) {
        if (imageEntries.size >= maxItems) break
        val prefix = post.text?.let { truncateText(it, 80) }
        post.images.forEachIndexed { idx, image ->
            if (imageEntries.size >= maxItems) return@forEachIndexed
            val label = image.label ?: prefix?.let {
                if (post.images.size > 1) "$it (${idx + 1}/${post.images.size})" else it
            }
            imageEntries.add(
                IndexedImageEntry(
                    image = if (label != null) image.copy(label = label) else image,
                    postId = post.postId,
                ),
            )
        }
    }

    if (imageEntries.isNotEmpty()) {
        val items = resolveImagesBounded(imageEntries, httpFetcher, context)
        if (items.isNotEmpty()) {
            val author = page.channelTitle ?: page.posts.firstOrNull()?.author
            val authorUrl = page.channelUrl ?: page.posts.firstOrNull()?.authorUrl
            val title = if (author != null) "$author \u2014 Posts" else "YouTube Posts"
            val meta = LinkedHashMap<String, JsonPrimitive>()
            meta["communityPost"] = JsonPrimitive(true)
            meta["postType"] = JsonPrimitive("channel-posts")
            return ExtractorResolveResult(
                media = ResolvedMedia(
                    provider = "youtube",
                    providerLabel = "YouTube",
                    url = url.toString(),
                    type = if (items.size > 1) "collection" else "single",
                    title = title,
                    author = author,
                    authorUrl = authorUrl,
                    thumbnailUrl = items.firstOrNull()?.thumbnailUrl,
                    items = items,
                    metadata = meta,
                ),
                rawInfoJson = null,
            )
        }
    }

    val videoOrPlaylistPost = page.posts.firstOrNull {
        it.videoId != null || it.playlistId != null || it.linkedVideoId != null || it.linkedPlaylistId != null
    }
    if (videoOrPlaylistPost != null) {
        return resolveSinglePost(url, videoOrPlaylistPost, httpFetcher, context, resolveYoutubeTarget)
    }

    if (page.posts.all { it.sponsorsOnly }) {
        throw seraError(
            SeraErrorCode.PRIVATE_CONTENT,
            message = "These YouTube posts are only available to channel members.",
            detail = "youtube-post: all channel posts are sponsors-only",
        )
    }

    throw seraError(
        SeraErrorCode.MEDIA_UNAVAILABLE,
        message = "This channel's posts don't contain any downloadable media.",
        detail = "youtube-post: channel posts tab has no downloadable media",
    )
}
