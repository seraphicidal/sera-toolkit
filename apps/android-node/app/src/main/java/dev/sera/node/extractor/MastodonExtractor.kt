package dev.sera.node.extractor

import dev.sera.node.model.ConversionSpec
import dev.sera.node.model.FetchPlan
import dev.sera.node.model.ResolvedItem
import dev.sera.node.model.ResolvedMedia
import dev.sera.node.model.ResolvedPlan
import dev.sera.node.model.SeraJson
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonPrimitive
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

private val MASTODON_STATUS_ID_REGEX = Regex("""(?:^/@[^/]+/|^/users/[^/]+/statuses/)(\d+)/?$""")
private val MASTODON_HTML_BR_P_REGEX = Regex("""<(?:br\s*/?|/p)>""", RegexOption.IGNORE_CASE)
private val MASTODON_HTML_TAG_REGEX = Regex("""<[^>]+>""")

@Serializable
data class MastodonOriginalMeta(
    val width: Int? = null,
    val height: Int? = null,
    val duration: Double? = null,
)

@Serializable
data class MastodonMeta(
    val original: MastodonOriginalMeta? = null,
)

@Serializable
data class MastodonAttachment(
    val id: String? = null,
    val type: String? = null,
    val url: String? = null,
    val preview_url: String? = null,
    val description: String? = null,
    val meta: MastodonMeta? = null,
)

@Serializable
data class MastodonAccount(
    val acct: String? = null,
    val display_name: String? = null,
)

@Serializable
data class MastodonStatus(
    val content: String? = null,
    val account: MastodonAccount? = null,
    val media_attachments: List<MastodonAttachment>? = null,
)

class MastodonExtractor(
    executor: MediaCommandExecutor,
    private val httpFetcher: HttpFetcher,
) : YtdlpBaseExtractor(executor) {

    override val id: String = "mastodon"
    override val label: String = "Mastodon"
    override val hosts: List<String> = MASTODON_HOSTS

    override fun normalize(url: HttpUrl): HttpUrl = normalizeUrl(url)

    override fun wantsPlaylist(url: HttpUrl): Boolean = true

    override fun strategiesWithRawCapture(
        url: HttpUrl,
        context: ExtractionExecutionContext,
        onRawJson: (String?) -> Unit,
    ): List<ExtractionStrategy> = listOf(
        ExtractionStrategy(
            id = "instance-api",
            label = "the instance's public API",
            run = {
                val media = resolveViaApi(url, context)
                if (media == null || media.items.isEmpty()) {
                    throw seraError(
                        SeraErrorCode.UNSUPPORTED_SOURCE,
                        detail = "mastodon: the status carries no attachments this API can read",
                    )
                }
                media
            },
        ),
        ExtractionStrategy(
            id = "ytdlp",
            label = "the extractor",
            available = { hostMatchesAny(url.host, hosts) },
            run = { runExtractor(url, context, onRawJson).media },
        ),
    )

    private suspend fun resolveViaApi(
        url: HttpUrl,
        context: ExtractionExecutionContext,
    ): ResolvedMedia? {
        val statusId = MASTODON_STATUS_ID_REGEX.find(url.encodedPath)?.groupValues?.get(1) ?: return null
        val endpoint = url.newBuilder()
            .encodedPath("/api/v1/statuses/$statusId")
            .query(null)
            .build()
        val allowPrivate = context.runtimeConfig.allowPrivateAddresses
        val status = try {
            val response = httpFetcher.fetchText(
                url = endpoint,
                maxBytes = 512L * 1024L,
                allowPrivateAddresses = allowPrivate,
                timeoutMs = context.resolveTimeoutMs,
                isCancelled = context.isCancelled,
            )
            SeraJson.decodeFromString(MastodonStatus.serializer(), response.body)
        } catch (error: Throwable) {
            if (error is CancellationException) throw error
            if (!hostMatchesAny(url.host, hosts)) {
                throw seraError(
                    SeraErrorCode.UNSUPPORTED_SOURCE,
                    detail = "mastodon: not a known mastodon instance",
                    cause = error,
                )
            }
            throw error
        }

        val attachments = status.media_attachments.orEmpty().filter { a ->
            val u = a.url
            u != null && u.startsWith("https://") && validateProviderUrl(u, allowPrivateAddresses = allowPrivate) != null
        }
        if (attachments.isEmpty()) return null

        val author = nonEmpty(status.account?.display_name)
            ?: nonEmpty(status.account?.acct)?.let { "@$it" }
        val text = stripMastodonHtml(status.content.orEmpty())
        val items = attachments.take(context.maxItemsPerJob).mapIndexedNotNull { index, attachment ->
            toMastodonItem(attachment, index, allowPrivate)
        }

        return ResolvedMedia(
            provider = id,
            providerLabel = label,
            url = url.toString(),
            type = if (items.size > 1) "collection" else "single",
            title = if (text.isNotEmpty()) truncateText(text, 200) else "Post by ${author ?: "a fediverse account"}",
            description = text.takeIf { it.isNotEmpty() }?.let { truncateText(it, 500) },
            author = author?.take(200),
            thumbnailUrl = items.firstOrNull()?.thumbnailUrl,
            items = items,
            metadata = mapOf("attachments" to JsonPrimitive(attachments.size.toString())),
        )
    }

    private fun toMastodonItem(
        attachment: MastodonAttachment,
        index: Int,
        allowPrivateAddresses: Boolean,
    ): ResolvedItem? {
        val kind = when (attachment.type) {
            "video" -> "video"
            "gifv" -> "gif"
            "audio" -> "audio"
            else -> "image"
        }
        val attachmentUrl = attachment.url ?: return null
        val ext = attachmentUrl.toHttpUrlOrNull()?.let { urlExtension(it) }.orEmpty()
        val container = normalizeContainer(ext, "bin")
        val width = attachment.meta?.original?.width?.takeIf { it > 0 }
        val height = attachment.meta?.original?.height?.takeIf { it > 0 }
        val duration = attachment.meta?.original?.duration?.takeIf { it.isFinite() && it >= 0.0 }
        val dimText = if (width != null && height != null) "$width \u00d7 $height" else null

        val plans = ArrayList<ResolvedPlan>()
        plans.add(
            ResolvedPlan(
                kind = kind,
                container = container,
                label = "Original",
                detail = joinDetail(container.uppercase(), dimText),
                width = width,
                height = height,
                requiresConversion = false,
                recommended = true,
                fetch = FetchPlan.Direct(url = attachmentUrl),
            ),
        )
        if (kind == "gif" && (duration == null || duration <= 30.0)) {
            plans.add(
                ResolvedPlan(
                    kind = "gif",
                    container = "gif",
                    label = "GIF",
                    detail = "Converted from the looping video",
                    requiresConversion = true,
                    recommended = false,
                    fetch = FetchPlan.Direct(url = attachmentUrl),
                    convert = ConversionSpec.Gif(),
                ),
            )
        }
        if (kind == "video") {
            plans.add(
                ResolvedPlan(
                    kind = "audio",
                    container = "mp3",
                    label = "MP3",
                    detail = "320 kbps \u00b7 extracted",
                    audioBitrateKbps = 320.0,
                    requiresConversion = true,
                    recommended = false,
                    fetch = FetchPlan.Direct(url = attachmentUrl),
                    convert = ConversionSpec.Audio(container = "mp3", bitrateKbps = 320),
                ),
            )
        }

        val safePreview = attachment.preview_url?.takeIf {
            it.startsWith("https://") && validateProviderUrl(it, allowPrivateAddresses = allowPrivateAddresses) != null
        }

        return ResolvedItem(
            sourceId = stableSourceId(attachment.id ?: index.toString()),
            index = index,
            kind = kind,
            title = nonEmpty(attachment.description)?.let { truncateText(it, 120) } ?: "Attachment ${index + 1}",
            thumbnailUrl = safePreview,
            width = width,
            height = height,
            duration = duration,
            container = container,
            plans = ensureRecommendations(plans),
        )
    }
}

private fun stripMastodonHtml(html: String): String =
    decodeHtmlEntities(
        html.replace(MASTODON_HTML_BR_P_REGEX, " ").replace(MASTODON_HTML_TAG_REGEX, ""),
        " ",
    ).replace(Regex("""\s+"""), " ").trim()
