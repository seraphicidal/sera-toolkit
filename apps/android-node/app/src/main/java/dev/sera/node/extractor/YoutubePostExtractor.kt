package dev.sera.node.extractor

import dev.sera.node.model.ConversionSpec
import dev.sera.node.model.FetchPlan
import dev.sera.node.model.ResolvedItem
import dev.sera.node.model.ResolvedMedia
import dev.sera.node.model.ResolvedPlan
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.serialization.json.JsonPrimitive
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

private const val YOUTUBE_POST_MAX_HTML_BYTES = 4L * 1024L * 1024L
private const val HEAD_PROBE_CONCURRENCY = 10
private const val HEAD_PROBE_TIMEOUT_MS = 1_500L
private const val STATIC_HEAD_SKIP_THRESHOLD = 1

const val YOUTUBE_POST_USER_AGENT =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

val YOUTUBE_POST_REQUEST_HEADERS: Map<String, String> = mapOf(
    "Accept-Language" to "en-US,en;q=0.9",
    "Cookie" to "SOCS=CAESHAgBEhJnd3NfMjAyMzA4MTAtMF9SQzIaAmVuIAEaBgiAo_CmBg",
)

private data class IndexedImageEntry(
    val image: ParsedPostImage,
    val postId: String? = null,
)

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
    skipStaticHeadProbe: Boolean = false,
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

    if (!skipStaticHeadProbe || image.isAnimatedHint) {
        val headTimeoutMs = minOf(context.resolveTimeoutMs, HEAD_PROBE_TIMEOUT_MS)
        try {
            val primaryParsed = primaryUrl.toHttpUrlOrNull()
            if (primaryParsed != null) {
                val head = httpFetcher.head(
                    url = primaryParsed,
                    allowPrivateAddresses = allowPrivate,
                    timeoutMs = headTimeoutMs,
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
                            timeoutMs = headTimeoutMs,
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
            if (safeFallback != null && safeFallback != primaryUrl) {
                downloadUrl = safeFallback
            }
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
                width = image.width,
                height = image.height,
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
                    width = image.width,
                    height = image.height,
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
            width = image.width,
            height = image.height,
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
            width = image.width,
            height = image.height,
            filesizeBytes = filesizeBytes,
            container = "webp",
            plans = ensureRecommendations(
                listOf(
                    ResolvedPlan(
                        kind = "gif",
                        container = "webp",
                        label = "Original",
                        detail = joinDetail("WEBP", filesizeBytes?.let { formatBytes(it.toDouble()) } ?: "animated"),
                        width = image.width,
                        height = image.height,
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
        width = image.width,
        height = image.height,
        filesizeBytes = filesizeBytes,
        container = container,
        plans = ensureRecommendations(
            listOf(
                ResolvedPlan(
                    kind = "image",
                    container = container,
                    label = "Original",
                    detail = joinDetail(container.uppercase(), filesizeBytes?.let { formatBytes(it.toDouble()) }),
                    width = image.width,
                    height = image.height,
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
    skipStaticWhenLarge: Boolean = false,
): List<ResolvedItem> = coroutineScope {
    val skipStaticHead = skipStaticWhenLarge && entries.size > STATIC_HEAD_SKIP_THRESHOLD
    val semaphore = Semaphore(HEAD_PROBE_CONCURRENCY)
    entries.mapIndexed { idx, entry ->
        async {
            semaphore.withPermit {
                resolveImageCandidate(entry.image, idx, httpFetcher, context, entry.postId, skipStaticHead)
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

private suspend fun delegateYoutubeTarget(
    originalUrl: HttpUrl,
    targetUrl: HttpUrl,
    post: ParsedYoutubePost,
    postType: String,
    context: ExtractionExecutionContext,
    resolveYoutubeTarget: suspend (HttpUrl, ExtractionExecutionContext) -> ExtractorResolveResult,
): ExtractorResolveResult {
    val delegated = resolveYoutubeTarget(targetUrl, context)
    val targeted = attachExplicitYtdlpTarget(delegated.media, targetUrl.toString())
    val meta = LinkedHashMap<String, JsonPrimitive>()
    targeted.metadata?.let { meta.putAll(it) }
    meta["communityPost"] = JsonPrimitive(true)
    if (post.postId != null) meta["postId"] = JsonPrimitive(post.postId)
    meta["postType"] = JsonPrimitive(postType)

    return delegated.copy(
        media = targeted.copy(
            url = originalUrl.toString(),
            description = targeted.description ?: post.text?.let { truncateText(it, 500) },
            metadata = meta,
        ),
    )
}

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
        return delegateYoutubeTarget(
            originalUrl = url,
            targetUrl = watchUrl,
            post = post,
            postType = if (post.videoId != null) "video" else "linked-video",
            context = context,
            resolveYoutubeTarget = resolveYoutubeTarget,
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
        return delegateYoutubeTarget(
            originalUrl = url,
            targetUrl = playlistUrl,
            post = post,
            postType = if (post.playlistId != null) "playlist" else "linked-playlist",
            context = context,
            resolveYoutubeTarget = resolveYoutubeTarget,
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
        val items = resolveImagesBounded(imageEntries, httpFetcher, context, skipStaticWhenLarge = true)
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
