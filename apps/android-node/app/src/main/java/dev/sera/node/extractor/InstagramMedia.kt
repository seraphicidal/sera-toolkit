package dev.sera.node.extractor

import dev.sera.node.model.ConversionSpec
import dev.sera.node.model.DEFAULT_INSTAGRAM_USER_AGENT
import dev.sera.node.model.FetchPlan
import dev.sera.node.model.ResolvedItem
import dev.sera.node.model.ResolvedMedia
import dev.sera.node.model.ResolvedPlan
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonPrimitive
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

const val INSTAGRAM_APP_ID = "936619743392459"
const val INSTAGRAM_EMBED_AGENT = "SERA.toolkit (+https://github.com/seraphicidal/sera-toolkit)"

@Serializable
data class InstagramCandidate(
    val url: String? = null,
    val width: Int? = null,
    val height: Int? = null,
)

@Serializable
data class InstagramImageVersions(
    val candidates: List<InstagramCandidate>? = null,
)

@Serializable
data class InstagramUser(
    val username: String? = null,
    val full_name: String? = null,
)

@Serializable
data class InstagramCaption(
    val text: String? = null,
)

@Serializable
data class InstagramNode(
    val id: String? = null,
    val code: String? = null,
    val media_type: Int? = null,
    val carousel_media: List<InstagramNode>? = null,
    val image_versions2: InstagramImageVersions? = null,
    val video_versions: List<InstagramCandidate>? = null,
    val video_duration: Double? = null,
    val accessibility_caption: String? = null,
    val user: InstagramUser? = null,
    val caption: InstagramCaption? = null,
)

@Serializable
data class InstagramMediaInfoResponse(
    val items: List<InstagramNode>? = null,
    val status: String? = null,
    val message: String? = null,
    val require_login: Boolean? = null,
    val requires_login: Boolean? = null,
)

@Serializable
data class InstagramOembed(
    val title: String? = null,
    val author_name: String? = null,
    val author_url: String? = null,
    val media_id: String? = null,
    val thumbnail_url: String? = null,
    val thumbnail_width: Int? = null,
    val thumbnail_height: Int? = null,
)

data class ImportedEntry(
    val s: String,
    val kind: String,
    val url: String,
    val w: Int? = null,
    val h: Int? = null,
    val container: String,
    val d: Double? = null,
)

data class InstagramSlide(
    val entry: ImportedEntry,
    val title: String,
    val thumbnailUrl: String? = null,
)

private val USERNAME_REGEX = Regex("""^[A-Za-z0-9._]{1,30}$""")
private val URL_EXT_REGEX = Regex("""\.([a-z0-9]{2,5})(?:[?#]|$)""", RegexOption.IGNORE_CASE)
private val SESSION_PREFIX_REGEX = Regex("""^sessionid=""", RegexOption.IGNORE_CASE)
private val SESSION_BAD_CHARS = Regex("""[\r\n\u0000-\u001f\u007f-\uffff]""")
private val EMBED_IMG_TAG_REGEX = Regex("""<img\b[^>]*class=["'][^"']*EmbeddedMediaImage[^"']*["'][^>]*>""", RegexOption.IGNORE_CASE)
private val ATTR_SRCSET_REGEX = Regex("""\bsrcset=["']([^"']+)["']""", RegexOption.IGNORE_CASE)
private val ATTR_SRC_REGEX = Regex("""\bsrc=["']([^"']+)["']""", RegexOption.IGNORE_CASE)
private val SRCSET_ITEM_REGEX = Regex("""(https://[^\s,]+)(?:\s+(\d+)w)?""", RegexOption.IGNORE_CASE)
private val EMBED_USERNAME_REGEX = Regex("""class=["'][^"']*UsernameText[^"']*["'][^>]*>([^<]+)<""", RegexOption.IGNORE_CASE)
private val EMBED_CAPTION_REGEX = Regex("""<div\b[^>]*class=["'][^"']*\bCaption\b[^"']*["'][^>]*>([\s\S]*?)</div>""", RegexOption.IGNORE_CASE)
private val EMBED_CAPTION_NOISE_REGEX = Regex("""<(?:a|div|span)\b[^>]*class=["'][^"']*(?:CaptionUsername|CaptionComments|CaptionCommentsExpand)[^"']*["'][^>]*>[\s\S]*?</(?:a|div|span)>""", RegexOption.IGNORE_CASE)
private val BR_TAG_REGEX = Regex("""<br\s*/?>""", RegexOption.IGNORE_CASE)
private val HTML_TAG_REGEX = Regex("""<[^>]+>""")
private val WHITESPACE_REGEX = Regex("""\s+""")

fun sanitizeInstagramSessionId(raw: String): String {
    val trimmed = SESSION_PREFIX_REGEX.replaceFirst(raw.trim(), "")
    val withoutTail = trimmed.substringBefore(';')
    return SESSION_BAD_CHARS.replace(withoutTail, "").trim()
}

fun sessionHeaders(
    sessionId: String,
    appId: String = INSTAGRAM_APP_ID,
    userAgent: String = DEFAULT_INSTAGRAM_USER_AGENT,
): Map<String, String> = mapOf(
    "x-ig-app-id" to appId,
    "x-requested-with" to "XMLHttpRequest",
    "sec-fetch-dest" to "empty",
    "sec-fetch-mode" to "cors",
    "sec-fetch-site" to "same-origin",
    "cookie" to "sessionid=${sanitizeInstagramSessionId(sessionId)}",
    "user-agent" to userAgent,
)

private fun widest(candidates: List<InstagramCandidate>?): InstagramCandidate? =
    candidates.orEmpty()
        .filter { nonEmpty(it.url) != null }
        .maxByOrNull { it.width ?: 0 }

private fun thumbnailCandidate(candidates: List<InstagramCandidate>?): InstagramCandidate? {
    val valid = candidates.orEmpty().filter { nonEmpty(it.url) != null }
    if (valid.isEmpty()) return null
    val compact = valid.filter { (it.width ?: 0) in 1..1080 }.maxByOrNull { it.width ?: 0 }
    if (compact != null) return compact
    return valid.minByOrNull { it.width ?: Int.MAX_VALUE }
}

private fun containerForUrl(url: String, fallback: String): String {
    val parsed = url.trim().toHttpUrlOrNull()
    val stp = parsed?.queryParameter("stp")?.lowercase().orEmpty()
    when {
        stp.contains("dst-jpg") || stp.contains("dst-jpeg") -> return "jpg"
        stp.contains("dst-webp") -> return "webp"
        stp.contains("dst-png") -> return "png"
        stp.contains("dst-avif") -> return "avif"
    }
    val target = parsed?.encodedPath ?: url
    val extension = URL_EXT_REGEX.find(target)?.groupValues?.get(1)?.lowercase()
    return when (extension) {
        "jpeg", "jpg" -> "jpg"
        "png", "webp", "avif", "mp4" -> extension
        else -> fallback
    }
}

private fun slideFrom(node: InstagramNode, position: Int): InstagramSlide? {
    val video = widest(node.video_versions)
    val image = widest(node.image_versions2?.candidates)
    val thumb = thumbnailCandidate(node.image_versions2?.candidates) ?: image
    val alt = nonEmpty(node.accessibility_caption)
    val sourceId = nonEmpty(node.id) ?: position.toString()

    val videoUrl = video?.url?.trim()?.takeIf { it.isNotEmpty() }
    if (node.media_type == 2 && videoUrl != null) {
        return InstagramSlide(
            entry = ImportedEntry(
                s = sourceId,
                kind = "video",
                url = videoUrl,
                w = video.width?.takeIf { it > 0 },
                h = video.height?.takeIf { it > 0 },
                container = containerForUrl(videoUrl, "mp4"),
                d = node.video_duration?.takeIf { it > 0.0 },
            ),
            title = if (alt != null) truncateText(alt, 120) else "Video ${position + 1}",
            thumbnailUrl = thumb?.url?.trim(),
        )
    }

    val imageUrl = image?.url?.trim()?.takeIf { it.isNotEmpty() } ?: return null
    return InstagramSlide(
        entry = ImportedEntry(
            s = sourceId,
            kind = "image",
            url = imageUrl,
            w = image.width?.takeIf { it > 0 },
            h = image.height?.takeIf { it > 0 },
            container = containerForUrl(imageUrl, "jpg"),
        ),
        title = if (alt != null) truncateText(alt, 120) else "Image ${position + 1}",
        thumbnailUrl = thumb?.url?.trim()?.takeIf { it.isNotEmpty() } ?: imageUrl,
    )
}

fun slidesFrom(node: InstagramNode, limit: Int): List<InstagramSlide> {
    val nodes = if (node.media_type == 8 && !node.carousel_media.isNullOrEmpty()) {
        node.carousel_media
    } else {
        listOf(node)
    }
    return nodes.take(limit).mapIndexedNotNull { position, slide -> slideFrom(slide, position) }
}

fun itemFromEntry(entry: ImportedEntry, index: Int): ResolvedItem {
    val original = ResolvedPlan(
        kind = entry.kind,
        container = entry.container,
        label = "Original",
        detail = listOfNotNull(
            entry.container.uppercase(),
            if (entry.w != null && entry.h != null) "${entry.w} \u00d7 ${entry.h}" else null,
        ).joinToString(" \u00b7 "),
        width = entry.w,
        height = entry.h,
        requiresConversion = false,
        recommended = true,
        fetch = FetchPlan.Direct(url = entry.url),
    )
    val plans = if (entry.kind == "video") {
        listOf(
            original,
            ResolvedPlan(
                kind = "audio",
                container = "mp3",
                label = "MP3",
                detail = "320 kbps \u00b7 extracted",
                audioBitrateKbps = 320.0,
                requiresConversion = true,
                recommended = false,
                fetch = FetchPlan.Direct(url = entry.url),
                convert = ConversionSpec.Audio(container = "mp3", bitrateKbps = 320),
            ),
        )
    } else {
        listOf(original)
    }

    return ResolvedItem(
        sourceId = entry.s.take(200),
        index = index,
        kind = entry.kind,
        width = entry.w,
        height = entry.h,
        duration = entry.d,
        container = entry.container,
        plans = ensureRecommendations(plans),
    )
}

fun itemsFrom(node: InstagramNode, limit: Int): List<ResolvedItem> =
    slidesFrom(node, limit).mapIndexed { index, slide ->
        itemFromEntry(slide.entry, index).copy(
            title = slide.title.take(500),
            thumbnailUrl = slide.thumbnailUrl,
        )
    }

fun titleFor(node: InstagramNode): Pair<String, String?> {
    val author = nonEmpty(node.user?.full_name) ?: nonEmpty(node.user?.username)
    val caption = nonEmpty(node.caption?.text)
    val title = if (caption != null) {
        truncateText(caption, 200)
    } else {
        "Post by ${author ?: "an Instagram account"}"
    }
    return title to author?.take(200)
}

fun authorUrlFor(node: InstagramNode): String? {
    val username = node.user?.username ?: return null
    return if (USERNAME_REGEX.matches(username)) "https://www.instagram.com/$username/" else null
}

fun coverItemFrom(
    oembed: InstagramOembed,
    cdnHosts: Collection<String> = DEFAULT_INSTAGRAM_CDN_HOSTS,
): ResolvedItem? {
    val url = nonEmpty(oembed.thumbnail_url) ?: return null
    if (!isAllowedMediaUrl(url, cdnHosts, requireHttps = true)) return null
    val width = oembed.thumbnail_width?.takeIf { it > 0 }
    val height = oembed.thumbnail_height?.takeIf { it > 0 }
    val container = containerForUrl(url, "jpg")

    return ResolvedItem(
        sourceId = nonEmpty(oembed.media_id)?.take(200) ?: "cover",
        index = 0,
        kind = "image",
        title = "Cover image",
        thumbnailUrl = url,
        width = width,
        height = height,
        container = container,
        plans = ensureRecommendations(
            listOf(
                ResolvedPlan(
                    kind = "image",
                    container = container,
                    label = "Cover image",
                    detail = listOfNotNull(
                        container.uppercase(),
                        if (width != null && height != null) "$width \u00d7 $height" else null,
                        "the preview Instagram publishes",
                    ).joinToString(" \u00b7 "),
                    width = width,
                    height = height,
                    requiresConversion = false,
                    recommended = true,
                    fetch = FetchPlan.Direct(url = url),
                ),
            ),
        ),
    )
}

fun buildInstagramOembedEndpoint(url: HttpUrl): HttpUrl =
    "https://www.instagram.com/api/v1/oembed/".toHttpUrl()
        .newBuilder()
        .addQueryParameter("url", url.toString())
        .build()

fun buildInstagramEmbedEndpoint(shortcode: String): HttpUrl =
    "https://www.instagram.com/p/".toHttpUrl()
        .newBuilder()
        .addPathSegment(shortcode)
        .addPathSegment("embed")
        .addPathSegment("captioned")
        .addPathSegment("")
        .build()

fun parseInstagramEmbedHtml(
    html: String,
    url: HttpUrl,
    cdnHosts: Collection<String> = DEFAULT_INSTAGRAM_CDN_HOSTS,
): ResolvedMedia? {
    val imgTag = EMBED_IMG_TAG_REGEX.find(html)?.value ?: return null
    val srcsetRaw = ATTR_SRCSET_REGEX.find(imgTag)?.groupValues?.get(1)
    val srcsetCandidates = if (srcsetRaw != null) {
        SRCSET_ITEM_REGEX.findAll(srcsetRaw).mapNotNull { m ->
            val candidateUrl = decodeHtmlEntities(m.groupValues[1]).trim()
            if (!isAllowedMediaUrl(candidateUrl, cdnHosts, requireHttps = true)) return@mapNotNull null
            val width = m.groupValues[2].toIntOrNull()?.takeIf { it > 0 }
            candidateUrl to width
        }.toList()
    } else {
        emptyList()
    }
    val directSrc = ATTR_SRC_REGEX.find(imgTag)?.groupValues?.get(1)
        ?.let { decodeHtmlEntities(it).trim() }
        ?.takeIf { isAllowedMediaUrl(it, cdnHosts, requireHttps = true) }

    val sorted = srcsetCandidates.sortedByDescending { it.second ?: 0 }
    val best = sorted.firstOrNull()
    val mediaUrl = best?.first ?: directSrc ?: return null
    val thumbUrl = sorted.firstOrNull { (it.second ?: 0) in 1..1080 }?.first
        ?: sorted.lastOrNull()?.first
        ?: mediaUrl

    val authorRaw = nonEmpty(EMBED_USERNAME_REGEX.find(html)?.groupValues?.get(1)?.let { decodeHtmlEntities(it) })
    val author = authorRaw?.removePrefix("@")?.take(200)
    val authorUrl = if (author != null && USERNAME_REGEX.matches(author)) {
        "https://www.instagram.com/$author/"
    } else {
        null
    }

    val rawCaption = EMBED_CAPTION_REGEX.find(html)?.groupValues?.get(1)
    val caption = rawCaption?.let { fragment ->
        val withoutNoise = EMBED_CAPTION_NOISE_REGEX.replace(fragment, "")
        val withSpaces = BR_TAG_REGEX.replace(withoutNoise, " ")
        val plain = HTML_TAG_REGEX.replace(withSpaces, " ")
        nonEmpty(WHITESPACE_REGEX.replace(decodeHtmlEntities(plain), " ").trim())
    }

    val container = containerForUrl(mediaUrl, "jpg")
    val width = best?.second
    val shortcode = shortcodeFrom(url) ?: "embed"
    val item = ResolvedItem(
        sourceId = shortcode.take(200),
        index = 0,
        kind = "image",
        title = if (caption != null) truncateText(caption, 120) else "Image 1",
        thumbnailUrl = thumbUrl,
        width = width,
        container = container,
        plans = ensureRecommendations(
            listOf(
                ResolvedPlan(
                    kind = "image",
                    container = container,
                    label = "Original",
                    detail = listOfNotNull(
                        container.uppercase(),
                        if (width != null) "${width}w" else null,
                    ).joinToString(" \u00b7 "),
                    width = width,
                    requiresConversion = false,
                    recommended = true,
                    fetch = FetchPlan.Direct(url = mediaUrl),
                ),
            ),
        ),
    )

    val title = if (caption != null) {
        truncateText(caption, 200)
    } else {
        "Post by ${author ?: "an Instagram account"}"
    }
    return ResolvedMedia(
        provider = "instagram",
        providerLabel = "Instagram",
        url = url.toString(),
        type = "single",
        title = title.take(500),
        author = author,
        authorUrl = authorUrl,
        thumbnailUrl = thumbUrl,
        items = listOf(item),
        metadata = mapOf(
            "source" to JsonPrimitive("embed"),
            "degraded" to JsonPrimitive("cover-image"),
            "items" to JsonPrimitive("1"),
        ),
    )
}

fun resolvedMediaFromInstagramNode(
    node: InstagramNode,
    url: String,
    maxItems: Int,
    cdnHosts: Collection<String> = DEFAULT_INSTAGRAM_CDN_HOSTS,
): ResolvedMedia {
    val items = itemsFrom(node, maxItems)
    if (items.isEmpty()) {
        throw seraError(SeraErrorCode.UNSUPPORTED_SOURCE, detail = "instagram: post had no usable media")
    }
    val mediaUrls = ArrayList<String>()
    for (item in items) {
        item.thumbnailUrl?.let { mediaUrls.add(it) }
        for (plan in item.plans) {
            val direct = plan.fetch as? FetchPlan.Direct
            if (direct != null) mediaUrls.add(direct.url)
        }
    }
    assertCdnHosts(mediaUrls, cdnHosts)

    val (title, author) = titleFor(node)
    return ResolvedMedia(
        provider = "instagram",
        providerLabel = "Instagram",
        url = url,
        type = if (items.size > 1) "collection" else "single",
        title = title.take(500),
        author = author,
        authorUrl = authorUrlFor(node),
        thumbnailUrl = items.firstOrNull()?.thumbnailUrl,
        items = items.take(200),
        metadata = mapOf(
            "items" to JsonPrimitive(items.size.toString()),
            "source" to JsonPrimitive("web-api"),
            "extractionStrategy" to JsonPrimitive("web-api"),
        ),
    )
}
