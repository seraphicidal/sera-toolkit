package dev.sera.node.extractor

import dev.sera.node.model.AudioExtractSpec
import dev.sera.node.model.ConversionSpec
import dev.sera.node.model.FetchHeaders
import dev.sera.node.model.FetchPlan
import dev.sera.node.model.ResolvedItem
import dev.sera.node.model.ResolvedMedia
import dev.sera.node.model.ResolvedPlan
import dev.sera.node.model.SeraJson
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import java.util.concurrent.ConcurrentHashMap

private val META_TAG_REGEX = Regex("""<meta\b([^>]*)/?>""", RegexOption.IGNORE_CASE)
private val LINK_TAG_REGEX = Regex("""<link\b([^>]*)/?>""", RegexOption.IGNORE_CASE)
private val TITLE_TAG_REGEX = Regex("""<title\b[^>]*>(.*?)</title>""", setOf(RegexOption.IGNORE_CASE, RegexOption.DOT_MATCHES_ALL))
private val VIDEO_BLOCK_REGEX = Regex("""<video\b([^>]*)>(.*?)</video>""", setOf(RegexOption.IGNORE_CASE, RegexOption.DOT_MATCHES_ALL))
private val AUDIO_BLOCK_REGEX = Regex("""<audio\b([^>]*)>(.*?)</audio>""", setOf(RegexOption.IGNORE_CASE, RegexOption.DOT_MATCHES_ALL))
private val SOURCE_TAG_REGEX = Regex("""<source\b([^>]*)/?>""", RegexOption.IGNORE_CASE)
private val JSON_LD_REGEX = Regex(
    """<script\b[^>]*\btype=["']application/ld\+json["'][^>]*>(.*?)</script>""",
    setOf(RegexOption.IGNORE_CASE, RegexOption.DOT_MATCHES_ALL),
)
private val GENERIC_ATTR_REGEX = Regex("""\b([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')""")

data class RobotsGroup(
    val allow: List<String>,
    val disallow: List<String>,
)

data class RobotsRules(
    val groups: List<RobotsGroup>,
)

fun parseRobots(text: String, userAgent: String = "sera-toolkit"): RobotsRules {
    val agent = userAgent.lowercase()
    data class MutableGroup(
        val agents: MutableList<String> = ArrayList(),
        val allow: MutableList<String> = ArrayList(),
        val disallow: MutableList<String> = ArrayList(),
    )
    val groups = ArrayList<MutableGroup>()
    var current: MutableGroup? = null
    var lastLineWasAgent = false

    for (rawLine in text.lineSequence()) {
        val line = rawLine.substringBefore('#').trim()
        if (line.isEmpty()) continue
        val sep = line.indexOf(':')
        if (sep < 0) continue
        val field = line.substring(0, sep).trim().lowercase()
        val value = line.substring(sep + 1).trim()
        if (field == "user-agent") {
            if (current == null || !lastLineWasAgent) {
                current = MutableGroup()
                groups.add(current)
            }
            if (value.isNotEmpty()) current.agents.add(value.lowercase())
            lastLineWasAgent = true
            continue
        }
        lastLineWasAgent = false
        val active = current ?: continue
        if (field == "allow" && value.isNotEmpty()) active.allow.add(value)
        else if (field == "disallow") active.disallow.add(value)
    }

    val named = groups.filter { g -> g.agents.any { a -> a != "*" && agent.contains(a) } }
    val wildcard = groups.filter { g -> g.agents.contains("*") }
    val applicable = named.ifEmpty { wildcard }
    return RobotsRules(groups = applicable.map { RobotsGroup(allow = it.allow, disallow = it.disallow) })
}

private fun robotsPatternMatches(pattern: String, path: String): Int {
    if (pattern.isEmpty() || pattern.length > 512) return -1
    val anchored = pattern.endsWith('$')
    val body = if (anchored) pattern.dropLast(1) else pattern
    if (!body.contains('*')) {
        val hit = if (anchored) path == body else path.startsWith(body)
        return if (hit) body.length else -1
    }
    val parts = body.split('*')
    val first = parts.first()
    if (!path.startsWith(first)) return -1
    var cursor = first.length
    val last = parts.last()
    if (anchored && (!path.endsWith(last) || path.length - last.length < cursor)) {
        return -1
    }
    val end = if (anchored) path.length - last.length else path.length
    val limit = if (anchored) parts.size - 1 else parts.size
    for (i in 1 until limit) {
        val part = parts[i]
        if (part.isEmpty()) continue
        val found = path.indexOf(part, cursor)
        if (found < 0 || found + part.length > end) return -1
        cursor = found + part.length
    }
    return body.length
}

fun isRobotsAllowed(rules: RobotsRules, path: String): Boolean {
    var bestAllow = -1
    var bestDisallow = -1
    for (group in rules.groups) {
        for (pattern in group.allow) bestAllow = maxOf(bestAllow, robotsPatternMatches(pattern, path))
        for (pattern in group.disallow) {
            if (pattern.isEmpty()) continue
            bestDisallow = maxOf(bestDisallow, robotsPatternMatches(pattern, path))
        }
    }
    if (bestDisallow < 0) return true
    return bestAllow >= bestDisallow
}

data class DiscoveredMediaEntry(
    val url: String,
    val kind: String,
    val source: String,
    val width: Int? = null,
    val height: Int? = null,
    val mimeType: String? = null,
)

data class DiscoveredPageMedia(
    val title: String? = null,
    val description: String? = null,
    val siteName: String? = null,
    val author: String? = null,
    val thumbnail: String? = null,
    val drmProtected: Boolean = false,
    val media: List<DiscoveredMediaEntry>,
)

private val SOURCE_RANK = mapOf(
    "og:video" to 0,
    "twitter:player" to 1,
    "video" to 2,
    "audio" to 3,
    "json-ld" to 4,
    "og:image" to 5,
    "link" to 6,
)

private fun parseHtmlAttributes(attrText: String): Map<String, String> {
    val out = LinkedHashMap<String, String>()
    for (m in GENERIC_ATTR_REGEX.findAll(attrText)) {
        val key = m.groupValues[1].lowercase()
        val value = m.groupValues[2].ifEmpty { m.groupValues[3] }
        out[key] = decodeHtmlEntities(value)
    }
    return out
}

private fun resolveAbsoluteMediaCandidate(candidate: String?, base: HttpUrl): String? {
    if (candidate.isNullOrBlank()) return null
    val trimmed = candidate.trim()
    if (trimmed.isEmpty() || trimmed.startsWith("data:") || trimmed.startsWith("blob:")) return null
    val resolved = base.resolve(trimmed) ?: return null
    if (resolved.scheme != "http" && resolved.scheme != "https") return null
    if (resolved.encodedUsername.isNotEmpty() || resolved.encodedPassword.isNotEmpty()) return null
    if (resolved.port != 80 && resolved.port != 443 && resolved.port != base.port) return null
    return resolved.toString()
}

private fun kindFromCandidateUrl(url: String, hint: String): String {
    val parsed = url.toHttpUrlOrNull() ?: return hint
    val ext = urlExtension(parsed) ?: return hint
    if (ext !in MEDIA_EXTENSIONS) return hint
    if (ext == "gif") return "gif"
    if (ext in IMAGE_EXTENSIONS) return "image"
    if (ext in AUDIO_EXTENSIONS) return "audio"
    return "video"
}

fun discoverHtmlMedia(html: String, pageUrl: HttpUrl): DiscoveredPageMedia {
    val found = ArrayList<DiscoveredMediaEntry>()
    val seen = HashSet<String>()

    fun add(
        rawUrl: String?,
        source: String,
        hint: String,
        width: Int? = null,
        height: Int? = null,
        mimeType: String? = null,
    ) {
        val abs = resolveAbsoluteMediaCandidate(rawUrl, pageUrl) ?: return
        if (!seen.add(abs)) return
        found.add(
            DiscoveredMediaEntry(
                url = abs,
                kind = kindFromCandidateUrl(abs, hint),
                source = source,
                width = width,
                height = height,
                mimeType = mimeType,
            ),
        )
    }

    val metas = LinkedHashMap<String, String>()
    for (m in META_TAG_REGEX.findAll(html)) {
        val attrs = parseHtmlAttributes(m.groupValues[1])
        val key = (attrs["property"] ?: attrs["name"])?.lowercase() ?: continue
        val content = attrs["content"] ?: continue
        if (key !in metas) metas[key] = content
    }

    fun meta(name: String): String? = metas[name.lowercase()]
    fun numericMeta(name: String): Int? = meta(name)?.toIntOrNull()?.takeIf { it > 0 }

    val ogVideoWidth = numericMeta("og:video:width")
    val ogVideoHeight = numericMeta("og:video:height")
    val ogVideoType = meta("og:video:type")?.substringBefore(';')?.trim()?.lowercase().orEmpty()
    val skipOgVideo = ogVideoType.isNotEmpty() && (
        ogVideoType.startsWith("text/") ||
            ogVideoType == "application/xhtml+xml" ||
            ogVideoType.contains("shockwave-flash")
        )
    if (!skipOgVideo) {
        for (prop in listOf("og:video:secure_url", "og:video:url", "og:video")) {
            val v = meta(prop)
            if (v != null) {
                add(v, "og:video", "video", ogVideoWidth, ogVideoHeight, meta("og:video:type"))
            }
        }
    }
    add(meta("twitter:player:stream"), "twitter:player", "video")

    for (videoMatch in VIDEO_BLOCK_REGEX.findAll(html)) {
        val attrs = parseHtmlAttributes(videoMatch.groupValues[1])
        add(attrs["src"], "video", "video")
        for (srcMatch in SOURCE_TAG_REGEX.findAll(videoMatch.groupValues[2])) {
            val sAttrs = parseHtmlAttributes(srcMatch.groupValues[1])
            add(sAttrs["src"], "video", "video", mimeType = sAttrs["type"])
        }
    }

    for (audioMatch in AUDIO_BLOCK_REGEX.findAll(html)) {
        val attrs = parseHtmlAttributes(audioMatch.groupValues[1])
        add(attrs["src"], "audio", "audio")
        for (srcMatch in SOURCE_TAG_REGEX.findAll(audioMatch.groupValues[2])) {
            val sAttrs = parseHtmlAttributes(srcMatch.groupValues[1])
            add(sAttrs["src"], "audio", "audio", mimeType = sAttrs["type"])
        }
    }

    var ldTitle: String? = null
    var ldAuthor: String? = null

    fun visitLd(node: JsonElement, depth: Int = 0) {
        if (depth > 3) return
        when (node) {
            is JsonArray -> node.forEach { visitLd(it, depth) }
            is JsonObject -> {
                if (ldTitle == null) {
                    val nameVal = (node["name"] as? JsonPrimitive)?.content?.trim()
                    if (!nameVal.isNullOrEmpty()) ldTitle = nameVal
                }
                if (ldAuthor == null) {
                    val authorElem = node["author"]
                    val aName = when (authorElem) {
                        is JsonPrimitive -> authorElem.content.trim()
                        is JsonObject -> (authorElem["name"] as? JsonPrimitive)?.content?.trim()
                        else -> null
                    }
                    if (!aName.isNullOrEmpty()) ldAuthor = aName
                }
                val typeElem = node["@type"]
                val types = when (typeElem) {
                    is JsonPrimitive -> listOf(typeElem.content)
                    is JsonArray -> typeElem.mapNotNull { (it as? JsonPrimitive)?.content }
                    else -> emptyList()
                }
                if ("VideoObject" in types || "AudioObject" in types) {
                    val contentUrl = (node["contentUrl"] as? JsonPrimitive)?.content
                    add(contentUrl, "json-ld", if ("AudioObject" in types) "audio" else "video")
                }
                (node["@graph"] as? JsonArray)?.forEach { visitLd(it, depth + 1) }
                node["video"]?.let { visitLd(it, depth + 1) }
            }
            else -> Unit
        }
    }

    for (ldMatch in JSON_LD_REGEX.findAll(html)) {
        val raw = ldMatch.groupValues[1].trim()
        if (raw.isEmpty() || raw.length > 512 * 1024) continue
        val parsed = runCatching { SeraJson.parseToJsonElement(raw) }.getOrNull() ?: continue
        visitLd(parsed)
    }

    add(
        meta("og:image:secure_url") ?: meta("og:image"),
        "og:image",
        "image",
        width = numericMeta("og:image:width"),
        height = numericMeta("og:image:height"),
    )

    for (linkMatch in LINK_TAG_REGEX.findAll(html)) {
        val attrs = parseHtmlAttributes(linkMatch.groupValues[1])
        if (attrs["rel"]?.lowercase() == "image_src") {
            add(attrs["href"], "link", "image")
        }
    }

    val htmlTitle = TITLE_TAG_REGEX.find(html)?.groupValues?.get(1)?.let {
        decodeHtmlEntities(it).replace(Regex("""\s+"""), " ").trim().takeIf { s -> s.isNotEmpty() }
    }
    val finalTitle = (meta("og:title") ?: htmlTitle ?: ldTitle)?.trim()?.takeIf { it.isNotEmpty() }
    val description = (meta("og:description") ?: meta("description"))?.trim()?.takeIf { it.isNotEmpty() }
    val siteName = meta("og:site_name")?.trim()?.takeIf { it.isNotEmpty() }
    val author = (meta("author") ?: ldAuthor ?: siteName ?: pageUrl.host).trim().takeIf { it.isNotEmpty() }
    val thumbnail = resolveAbsoluteMediaCandidate(meta("og:image:secure_url") ?: meta("og:image"), pageUrl)
    val lowerHtml = html.lowercase()
    val drmProtected = found.isEmpty() && (
        lowerHtml.contains("com.widevine.alpha") ||
            lowerHtml.contains("com.microsoft.playready") ||
            lowerHtml.contains("com.apple.fps")
        )

    return DiscoveredPageMedia(
        title = finalTitle,
        description = description,
        siteName = siteName,
        author = author,
        thumbnail = thumbnail,
        drmProtected = drmProtected,
        media = found.sortedBy { SOURCE_RANK[it.source] ?: 99 },
    )
}

class GenericExtractor(
    executor: MediaCommandExecutor,
    private val httpFetcher: HttpFetcher,
) : YtdlpBaseExtractor(executor) {

    override val id: String = "generic"
    override val label: String = "Web page"
    override val hosts: List<String> = emptyList()

    private data class CachedRobots(
        val rules: RobotsRules,
        val expiresAtMs: Long,
    )

    private val robotsCache = ConcurrentHashMap<String, CachedRobots>()

    override fun normalize(url: HttpUrl): HttpUrl = normalizeUrl(url)

    override fun useExtractors(
        url: HttpUrl,
        context: ExtractionExecutionContext,
    ): String = "default"

    override suspend fun resolve(
        url: HttpUrl,
        context: ExtractionExecutionContext,
    ): ExtractorResolveResult {
        assertRobotsAllows(url, context)

        val directExt = urlExtension(url)
        if (directExt == "m3u8" || directExt == "mpd") {
            val item = toDiscoveredItem(
                DiscoveredMediaEntry(url = url.toString(), kind = "video", source = "video"),
                0,
            )
            return ExtractorResolveResult(
                media = ResolvedMedia(
                    provider = id,
                    providerLabel = label,
                    url = url.toString(),
                    type = "single",
                    title = url.host,
                    items = listOf(item),
                    metadata = mapOf("discoveredFrom" to JsonPrimitive("manifest")),
                ),
            )
        }

        val allowPrivate = context.runtimeConfig.allowPrivateAddresses
        var finalPageUrl = url
        val page = try {
            val resp = httpFetcher.fetchText(
                url = url,
                maxBytes = 2L * 1024L * 1024L,
                allowPrivateAddresses = allowPrivate,
                timeoutMs = context.resolveTimeoutMs,
                isCancelled = context.isCancelled,
            )
            val resolvedUrl = parseUserUrl(resp.url.ifEmpty { url.toString() }, allowPrivateAddresses = allowPrivate).url
            finalPageUrl = resolvedUrl
            discoverHtmlMedia(resp.body, resolvedUrl)
        } catch (error: Throwable) {
            if (error is CancellationException) throw error
            if (error is SeraException && (
                    error.code == SeraErrorCode.BLOCKED_ADDRESS ||
                        error.code == SeraErrorCode.INVALID_URL ||
                        error.code == SeraErrorCode.NETWORK_ERROR ||
                        error.code == SeraErrorCode.DRM_PROTECTED ||
                        error.code == SeraErrorCode.CANCELLED ||
                        error.code == SeraErrorCode.TIMEOUT ||
                        error.detail?.startsWith("robots.txt disallows") == true
                    )
            ) {
                throw error
            }
            null
        }

        val pageReferer = FetchHeaders(referer = finalPageUrl.toString())
        val allowedMedia = page?.media?.mapNotNull { entry ->
            val checked = validateProviderUrl(entry.url, allowPrivateAddresses = allowPrivate) ?: return@mapNotNull null
            entry.copy(url = checked)
        }.orEmpty()
        val playableMedia = allowedMedia.filter { it.kind == "video" || it.kind == "audio" }
        val staticImages = allowedMedia.filter { it.kind == "image" || it.kind == "gif" }

        fun buildFromEntries(entries: List<DiscoveredMediaEntry>): ExtractorResolveResult {
            val selected = entries.take(context.maxItemsPerJob)
            val items = selected.mapIndexed { index, media -> toDiscoveredItem(media, index, pageReferer) }
            val thumbnailUrl = validateProviderUrl(page?.thumbnail, allowPrivateAddresses = allowPrivate)
            return ExtractorResolveResult(
                media = ResolvedMedia(
                    provider = id,
                    providerLabel = (page?.siteName ?: label).take(64),
                    url = url.toString(),
                    type = if (items.size > 1) "collection" else "single",
                    title = page?.title?.let { truncateText(it, 200) } ?: url.host,
                    description = page?.description?.let { truncateText(it, 500) },
                    author = page?.author?.take(200),
                    thumbnailUrl = thumbnailUrl,
                    items = items,
                    metadata = mapOf("discoveredFrom" to JsonPrimitive(selected.firstOrNull()?.source ?: "unknown")),
                ),
            )
        }

        if (playableMedia.isNotEmpty()) {
            return buildFromEntries(playableMedia)
        }

        if (page != null && page.drmProtected && allowedMedia.isEmpty()) {
            throw seraError(
                SeraErrorCode.DRM_PROTECTED,
                detail = "generic: DRM protected media on ${url.host}",
            )
        }

        if (page != null && directExt != null && directExt in MEDIA_EXTENSIONS) {
            throw seraError(
                SeraErrorCode.UNSUPPORTED_SOURCE,
                detail = "generic: no declared media on ${url.host}",
            )
        }

        try {
            val delegated = super.resolve(url, context)
            val resolvedOrigin = delegated.media.url.toHttpUrlOrNull()?.let { "${it.scheme}://${it.host}:${it.port}" }
            val originalOrigin = "${url.scheme}://${url.host}:${url.port}"
            val sameOriginMedia = if (resolvedOrigin == originalOrigin) {
                delegated.media
            } else {
                delegated.media.copy(url = url.toString())
            }
            return delegated.copy(media = sameOriginMedia)
        } catch (error: Throwable) {
            if (error is CancellationException) throw error
            val sera = SeraException.from(error)
            if (sera.code != SeraErrorCode.UNSUPPORTED_SOURCE && sera.code != SeraErrorCode.MEDIA_UNAVAILABLE) {
                throw sera
            }
        }

        if (staticImages.isNotEmpty()) {
            return buildFromEntries(staticImages)
        }

        throw seraError(
            SeraErrorCode.UNSUPPORTED_SOURCE,
            detail = "generic: no declared media on ${url.host}",
        )
    }

    private suspend fun assertRobotsAllows(url: HttpUrl, context: ExtractionExecutionContext) {
        val allowPrivate = context.runtimeConfig.allowPrivateAddresses
        parseUserUrl(url.toString(), allowPrivateAddresses = allowPrivate)
        val robotsUrl = url.newBuilder().encodedPath("/robots.txt").query(null).build()
        val originKey = "${url.scheme}://${url.host.lowercase()}:${url.port}"
        val now = System.currentTimeMillis()
        val cached = robotsCache[originKey]
        val rules = if (cached != null && cached.expiresAtMs > now) {
            cached.rules
        } else {
            val resp = try {
                httpFetcher.fetchText(
                    url = robotsUrl,
                    maxBytes = 512L * 1024L,
                    allowPrivateAddresses = allowPrivate,
                    timeoutMs = minOf(context.resolveTimeoutMs, 3_000L),
                    isCancelled = context.isCancelled,
                )
            } catch (error: Throwable) {
                if (error is CancellationException) throw error
                if (error is SeraException && error.code == SeraErrorCode.BLOCKED_ADDRESS) {
                    throw error
                }
                val detail = (error as? SeraException)?.detail.orEmpty()
                if (detail == "GET 403" || detail == "GET 404" || detail == "GET 410") {
                    if (robotsCache.size >= 200) robotsCache.clear()
                    robotsCache[originKey] = CachedRobots(rules = RobotsRules(emptyList()), expiresAtMs = now + 60_000L)
                }
                return
            }
            if (resp.url.isNotEmpty()) {
                parseUserUrl(resp.url, allowPrivateAddresses = allowPrivate)
            }
            val parsed = parseRobots(resp.body, "sera-toolkit")
            if (robotsCache.size >= 200) robotsCache.clear()
            robotsCache[originKey] = CachedRobots(rules = parsed, expiresAtMs = now + 60_000L)
            parsed
        }
        val queryPart = url.encodedQuery?.let { "?$it" }.orEmpty()
        val targetPath = "${url.encodedPath}$queryPart"
        if (!isRobotsAllowed(rules, targetPath)) {
            throw seraError(
                SeraErrorCode.UNSUPPORTED_SOURCE,
                message = "This site asks not to be read automatically.",
                hint = "Try a direct link to the media file instead.",
                detail = "robots.txt disallows $targetPath",
            )
        }
    }

    private fun toDiscoveredItem(
        media: DiscoveredMediaEntry,
        index: Int,
        fetchHeaders: FetchHeaders? = null,
    ): ResolvedItem {
        val kind = if (media.kind == "unknown") "video" else media.kind
        val ext = media.url.toHttpUrlOrNull()?.let { urlExtension(it) }.orEmpty()
        val mime = media.mimeType?.lowercase().orEmpty()
        val isManifest = ext == "m3u8" ||
            ext == "mpd" ||
            mime.contains("mpegurl") ||
            mime.contains("dash+xml")
        val container = if (isManifest) "mp4" else normalizeDirectContainer(mime, ext)

        val safeWidth = media.width?.takeIf { it > 0 }
        val safeHeight = media.height?.takeIf { it > 0 }
        val safeSourceId = stableSourceId(media.url)

        if (isManifest) {
            val plans = listOf(
                ResolvedPlan(
                    kind = "video",
                    container = "mp4",
                    label = "Original",
                    detail = if (ext == "mpd") "MP4 \u00b7 DASH stream" else "MP4 \u00b7 HLS stream",
                    width = safeWidth,
                    height = safeHeight,
                    requiresConversion = false,
                    recommended = true,
                    fetch = FetchPlan.Ytdlp(
                        selector = "bestvideo+bestaudio/best",
                        merge = "mp4",
                        target = media.url,
                        useExtractors = "default",
                        headers = fetchHeaders,
                    ),
                ),
                ResolvedPlan(
                    kind = "audio",
                    container = "mp3",
                    label = "MP3",
                    detail = "320 kbps \u00b7 extracted",
                    audioBitrateKbps = 320.0,
                    requiresConversion = true,
                    recommended = true,
                    fetch = FetchPlan.Ytdlp(
                        selector = "bestaudio/best",
                        audio = AudioExtractSpec(format = "mp3", quality = "320K"),
                        target = media.url,
                        useExtractors = "default",
                        headers = fetchHeaders,
                    ),
                ),
            )
            return ResolvedItem(
                sourceId = safeSourceId,
                index = index,
                kind = "video",
                width = safeWidth,
                height = safeHeight,
                container = "mp4",
                plans = ensureRecommendations(plans),
            )
        }

        val plans = ArrayList<ResolvedPlan>()
        plans.add(
            ResolvedPlan(
                kind = kind,
                container = container,
                label = "Original",
                detail = container.uppercase(),
                width = safeWidth,
                height = safeHeight,
                requiresConversion = false,
                recommended = true,
                fetch = FetchPlan.Direct(url = media.url, headers = fetchHeaders),
            ),
        )
        if (kind == "video") {
            plans.add(
                ResolvedPlan(
                    kind = "audio",
                    container = "mp3",
                    label = "MP3",
                    detail = "320 kbps \u00b7 extracted",
                    audioBitrateKbps = 320.0,
                    requiresConversion = true,
                    recommended = true,
                    fetch = FetchPlan.Direct(url = media.url, headers = fetchHeaders),
                    convert = ConversionSpec.Audio(container = "mp3", bitrateKbps = 320),
                ),
            )
        }
        return ResolvedItem(
            sourceId = safeSourceId,
            index = index,
            kind = kind,
            width = safeWidth,
            height = safeHeight,
            container = container,
            plans = ensureRecommendations(plans),
        )
    }
}
