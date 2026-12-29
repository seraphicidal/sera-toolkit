package dev.sera.node.extractor

import dev.sera.node.model.AudioExtractSpec
import dev.sera.node.model.FetchPlan
import dev.sera.node.model.ResolvedItem
import dev.sera.node.model.ResolvedMedia
import dev.sera.node.model.ResolvedPlan
import dev.sera.node.model.SeraJson
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonPrimitive
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import java.util.concurrent.ConcurrentHashMap

private val BLUESKY_SUFFIX_EXT_REGEX = Regex("""@([a-z0-9]+)(?:[?#]|$)""", RegexOption.IGNORE_CASE)
private const val HANDLE_CACHE_TTL_MS = 15L * 60L * 1000L
private const val HANDLE_CACHE_MAX_ENTRIES = 256

private data class CachedDid(
    val did: String,
    val expiresAtMs: Long,
)

@Serializable
data class BlueskyAspectRatio(
    val width: Int? = null,
    val height: Int? = null,
)

@Serializable
data class BlueskyImage(
    val fullsize: String? = null,
    val thumb: String? = null,
    val alt: String? = null,
    val aspectRatio: BlueskyAspectRatio? = null,
)

@Serializable
data class BlueskyMediaEmbed(
    val images: List<BlueskyImage>? = null,
    val playlist: String? = null,
    val thumbnail: String? = null,
    val alt: String? = null,
    val aspectRatio: BlueskyAspectRatio? = null,
)

@Serializable
data class BlueskyEmbed(
    val images: List<BlueskyImage>? = null,
    val playlist: String? = null,
    val thumbnail: String? = null,
    val alt: String? = null,
    val aspectRatio: BlueskyAspectRatio? = null,
    val media: BlueskyMediaEmbed? = null,
)

@Serializable
data class BlueskyAuthor(
    val handle: String? = null,
    val displayName: String? = null,
)

@Serializable
data class BlueskyRecord(
    val text: String? = null,
)

@Serializable
data class BlueskyPost(
    val author: BlueskyAuthor? = null,
    val record: BlueskyRecord? = null,
    val embed: BlueskyEmbed? = null,
)

@Serializable
private data class BlueskyThreadNode(
    val post: BlueskyPost? = null,
)

@Serializable
private data class BlueskyThreadResponse(
    val thread: BlueskyThreadNode? = null,
)

@Serializable
private data class BlueskyDidResponse(
    val did: String? = null,
)

class BlueskyExtractor(
    executor: MediaCommandExecutor,
    private val httpFetcher: HttpFetcher,
) : YtdlpBaseExtractor(executor) {

    override val id: String = "bluesky"
    override val label: String = "Bluesky"
    override val hosts: List<String> = BLUESKY_HOSTS

    private val handleCache = ConcurrentHashMap<String, CachedDid>()

    override fun normalize(url: HttpUrl): HttpUrl = normalizeUrl(url)

    override fun wantsPlaylist(url: HttpUrl): Boolean = true

    override fun strategiesWithRawCapture(
        url: HttpUrl,
        context: ExtractionExecutionContext,
        onRawJson: (String?) -> Unit,
    ): List<ExtractionStrategy> = listOf(
        ExtractionStrategy(
            id = "at-protocol",
            label = "Bluesky's public API",
            run = { resolveViaAtProtocol(url, context) },
        ),
        ExtractionStrategy(
            id = "ytdlp",
            label = "the extractor",
            run = { runExtractor(url, context, onRawJson).media },
        ),
    )

    private suspend fun resolveViaAtProtocol(
        url: HttpUrl,
        context: ExtractionExecutionContext,
    ): ResolvedMedia {
        val original = seraError(
            SeraErrorCode.UNSUPPORTED_SOURCE,
            detail = "bluesky: not a post URL this API can read",
        )
        val parts = url.pathSegments.filter { it.isNotEmpty() }
        val actor = parts.getOrNull(1)
        val rkey = parts.getOrNull(3)
        if (actor.isNullOrBlank() || rkey.isNullOrBlank() || parts.getOrNull(0) != "profile" || parts.getOrNull(2) != "post") {
            throw original
        }

        val post = try {
            val did = if (actor.startsWith("did:")) actor else resolveHandleCached(actor, context)
            readPost(did, rkey, context)
        } catch (error: Throwable) {
            if (error is CancellationException) throw error
            if (error is SeraException && (
                    error.code == SeraErrorCode.CANCELLED ||
                        error.code == SeraErrorCode.TIMEOUT ||
                        error.code == SeraErrorCode.BLOCKED_ADDRESS
                    )
            ) {
                throw error
            }
            throw original
        }

        val allowPrivate = context.runtimeConfig.allowPrivateAddresses
        val author = nonEmpty(post.author?.displayName) ?: nonEmpty(post.author?.handle)
        val text = post.record?.text?.trim().orEmpty()
        val title = if (text.isNotEmpty()) truncateText(text, 200) else "Post by ${author ?: "Bluesky user"}"

        val rawPlaylist = post.embed?.playlist ?: post.embed?.media?.playlist
        val safePlaylist = rawPlaylist?.takeIf {
            it.startsWith("https://") && validateProviderUrl(it, allowPrivateAddresses = allowPrivate) != null
        }
        if (safePlaylist != null) {
            val aspect = post.embed?.aspectRatio ?: post.embed?.media?.aspectRatio
            val width = aspect?.width?.takeIf { it > 0 }
            val height = aspect?.height?.takeIf { it > 0 }
            val dimText = if (width != null && height != null) "$width \u00d7 $height" else null
            val rawThumb = post.embed?.thumbnail ?: post.embed?.media?.thumbnail
            val safeThumb = rawThumb?.takeIf {
                it.startsWith("https://") && validateProviderUrl(it, allowPrivateAddresses = allowPrivate) != null
            }
            val altText = (post.embed?.alt ?: post.embed?.media?.alt)?.trim()?.takeIf { it.isNotEmpty() }
            val videoItem = ResolvedItem(
                sourceId = stableSourceId("bsky-video-$rkey"),
                index = 0,
                kind = "video",
                title = altText?.let { truncateText(it, 120) } ?: title,
                thumbnailUrl = safeThumb,
                width = width,
                height = height,
                container = "mp4",
                plans = ensureRecommendations(
                    listOf(
                        ResolvedPlan(
                            kind = "video",
                            container = "mp4",
                            label = qualityLabel(height, width),
                            detail = joinDetail("MP4", dimText, "HLS"),
                            width = width,
                            height = height,
                            requiresConversion = false,
                            recommended = true,
                            fetch = FetchPlan.Ytdlp(
                                selector = "bestvideo+bestaudio/best",
                                merge = "mp4",
                                target = safePlaylist,
                                useExtractors = "default",
                            ),
                        ),
                        ResolvedPlan(
                            kind = "audio",
                            container = "mp3",
                            label = "MP3",
                            detail = "192 kbps \u00b7 extracted",
                            audioBitrateKbps = 192.0,
                            requiresConversion = true,
                            recommended = false,
                            fetch = FetchPlan.Ytdlp(
                                selector = "bestaudio/best",
                                audio = AudioExtractSpec(format = "mp3", quality = "192K"),
                                target = safePlaylist,
                                useExtractors = "default",
                            ),
                        ),
                    ),
                ),
            )
            return ResolvedMedia(
                provider = id,
                providerLabel = label,
                url = url.toString(),
                type = "single",
                title = title,
                description = text.takeIf { it.isNotEmpty() }?.let { truncateText(it, 500) },
                author = author?.take(200),
                thumbnailUrl = safeThumb,
                items = listOf(videoItem),
                metadata = mapOf("source" to JsonPrimitive("at-protocol-video")),
            )
        }

        val candidates = post.embed?.images ?: post.embed?.media?.images ?: emptyList()
        val images = candidates.filter { img ->
            val u = img.fullsize
            u != null && u.startsWith("https://") && validateProviderUrl(u, allowPrivateAddresses = allowPrivate) != null
        }
        if (images.isEmpty()) throw original

        val items = images.take(context.maxItemsPerJob).mapIndexedNotNull { index, image ->
            val fullsize = image.fullsize ?: return@mapIndexedNotNull null
            val parsedFull = fullsize.toHttpUrlOrNull()
            val pathExt = parsedFull?.let { urlExtension(it) }.orEmpty()
            val suffixExt = BLUESKY_SUFFIX_EXT_REGEX.find(fullsize)?.groupValues?.get(1).orEmpty()
            val detected = normalizeContainer(suffixExt.ifEmpty { pathExt.ifEmpty { "jpg" } }, "bin")
            val container = if (detected == "bin") "jpg" else detected
            val width = image.aspectRatio?.width?.takeIf { it > 0 }
            val height = image.aspectRatio?.height?.takeIf { it > 0 }
            val dimText = if (width != null && height != null) "$width \u00d7 $height" else null
            val safeThumb = image.thumb?.takeIf {
                it.startsWith("https://") && validateProviderUrl(it, allowPrivateAddresses = allowPrivate) != null
            } ?: fullsize
            ResolvedItem(
                sourceId = stableSourceId(fullsize.substringAfterLast('/').ifEmpty { index.toString() }),
                index = index,
                kind = "image",
                title = image.alt?.trim()?.takeIf { it.isNotEmpty() }?.let { truncateText(it, 120) } ?: "Image ${index + 1}",
                thumbnailUrl = safeThumb,
                width = width,
                height = height,
                container = container,
                plans = ensureRecommendations(
                    listOf(
                        ResolvedPlan(
                            kind = "image",
                            container = container,
                            label = "Original",
                            detail = joinDetail(container.uppercase(), dimText),
                            width = width,
                            height = height,
                            requiresConversion = false,
                            recommended = true,
                            fetch = FetchPlan.Direct(url = fullsize),
                        ),
                    ),
                ),
            )
        }

        return ResolvedMedia(
            provider = id,
            providerLabel = label,
            url = url.toString(),
            type = if (items.size > 1) "collection" else "single",
            title = title,
            description = text.takeIf { it.isNotEmpty() }?.let { truncateText(it, 500) },
            author = author?.take(200),
            thumbnailUrl = items.firstOrNull()?.thumbnailUrl,
            items = items,
            metadata = mapOf("images" to JsonPrimitive(images.size.toString())),
        )
    }

    private suspend fun resolveHandleCached(handle: String, context: ExtractionExecutionContext): String {
        val key = handle.lowercase()
        val now = System.currentTimeMillis()
        handleCache[key]?.let { entry ->
            if (entry.expiresAtMs > now) return entry.did
        }
        val endpoint = "https://public.api.bsky.app/xrpc/com.atproto.identity.resolveHandle".toHttpUrl()
            .newBuilder()
            .addQueryParameter("handle", handle)
            .build()
        val response = httpFetcher.fetchText(
            url = endpoint,
            maxBytes = 64L * 1024L,
            allowPrivateAddresses = context.runtimeConfig.allowPrivateAddresses,
            timeoutMs = context.resolveTimeoutMs,
            isCancelled = context.isCancelled,
        )
        val parsed = SeraJson.decodeFromString(BlueskyDidResponse.serializer(), response.body)
        val did = parsed.did
        if (did.isNullOrBlank() || !did.startsWith("did:")) {
            throw seraError(SeraErrorCode.MEDIA_UNAVAILABLE, detail = "bluesky: handle did not resolve")
        }
        if (handleCache.size >= HANDLE_CACHE_MAX_ENTRIES) handleCache.clear()
        handleCache[key] = CachedDid(did = did, expiresAtMs = now + HANDLE_CACHE_TTL_MS)
        return did
    }

    private suspend fun readPost(
        did: String,
        rkey: String,
        context: ExtractionExecutionContext,
    ): BlueskyPost {
        val endpoint = "https://public.api.bsky.app/xrpc/app.bsky.feed.getPostThread".toHttpUrl()
            .newBuilder()
            .addQueryParameter("uri", "at://$did/app.bsky.feed.post/$rkey")
            .addQueryParameter("depth", "0")
            .addQueryParameter("parentHeight", "0")
            .build()
        val response = httpFetcher.fetchText(
            url = endpoint,
            maxBytes = 512L * 1024L,
            allowPrivateAddresses = context.runtimeConfig.allowPrivateAddresses,
            timeoutMs = context.resolveTimeoutMs,
            isCancelled = context.isCancelled,
        )
        val parsed = SeraJson.decodeFromString(BlueskyThreadResponse.serializer(), response.body)
        return parsed.thread?.post
            ?: throw seraError(SeraErrorCode.MEDIA_UNAVAILABLE, detail = "bluesky: no post in thread")
    }
}
