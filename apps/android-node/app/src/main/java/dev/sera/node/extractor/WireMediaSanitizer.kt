package dev.sera.node.extractor

import dev.sera.node.model.FetchHeaders
import dev.sera.node.model.FetchPlan
import dev.sera.node.model.ResolvedMedia

private const val MAX_WIRE_ITEMS = 200
private const val MAX_WIRE_PLANS_PER_ITEM = 64
private const val MAX_WIRE_SUBTITLES_PER_ITEM = 100
private const val MAX_WIRE_EXTRACTOR_ARGS = 20
private val WIRE_SUBTITLE_LANG = Regex("""^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$""")
private val SAFE_WIRE_USE_EXTRACTORS = Regex("""^[A-Za-z0-9][A-Za-z0-9_.:,+-]{0,99}$""")
private val SAFE_WIRE_SELECTOR = Regex("""^[A-Za-z0-9_+.*\[\]=!<>~^:,\s/-]{1,500}$""")
private val SAFE_USER_AGENT = Regex("""^[\x20-\x7e]{1,512}$""")

internal fun sanitizeFetchHeaders(
    headers: FetchHeaders?,
    allowPrivateAddresses: Boolean,
): FetchHeaders? {
    if (headers == null) return null
    val referer = validateProviderUrl(headers.referer, allowPrivateAddresses = allowPrivateAddresses)
    val origin = validateProviderUrl(headers.origin, allowPrivateAddresses = allowPrivateAddresses)
        ?.takeIf { it.length <= 512 }
    val userAgent = headers.userAgent?.trim()?.takeIf {
        it.isNotEmpty() && !it.startsWith("-") && SAFE_USER_AGENT.matches(it)
    }
    if (referer == null && origin == null && userAgent == null) return null
    return FetchHeaders(
        referer = referer,
        origin = origin,
        userAgent = userAgent,
    )
}

fun sanitizeResolvedMedia(
    media: ResolvedMedia,
    allowPrivateAddresses: Boolean = false,
    fallbackUrl: String? = null,
): ResolvedMedia {
    val sanitizedMediaUrl = validateProviderUrl(media.url, allowPrivateAddresses = allowPrivateAddresses)
        ?: fallbackUrl?.let { validateProviderUrl(it, allowPrivateAddresses = allowPrivateAddresses) }
        ?: throw seraError(
            SeraErrorCode.INVALID_URL,
            detail = "resolved media url violates wire contract",
        )
    val sanitizedItems = media.items.mapNotNull { item ->
        val sanitizedSubtitles = item.subtitles?.mapNotNull { track ->
            val lang = track.lang.trim().take(40)
            if (!WIRE_SUBTITLE_LANG.matches(lang)) {
                null
            } else {
                track.copy(
                    lang = lang,
                    label = track.label.trim().take(100).ifEmpty { lang },
                )
            }
        }?.take(MAX_WIRE_SUBTITLES_PER_ITEM)?.ifEmpty { null }
        val sanitizedPlans = item.plans.mapNotNull { plan ->
            val sanitizedFetch = when (val fetch = plan.fetch) {
                is FetchPlan.Ytdlp -> {
                    val cleanSelector = fetch.selector.trim()
                    if (
                        cleanSelector.isEmpty() ||
                        cleanSelector.startsWith("-") ||
                        !SAFE_WIRE_SELECTOR.matches(cleanSelector)
                    ) {
                        return@mapNotNull null
                    }
                    val rawTarget = fetch.target?.trim()?.ifEmpty { null }
                    val cleanTarget = if (rawTarget != null) {
                        validateProviderUrl(rawTarget, allowPrivateAddresses = allowPrivateAddresses)
                            ?: return@mapNotNull null
                    } else {
                        null
                    }
                    val safeHeaders = sanitizeFetchHeaders(fetch.headers, allowPrivateAddresses)
                    fetch.copy(
                        selector = cleanSelector,
                        extractorArgs = fetch.extractorArgs
                            ?.map { it.trim() }
                            ?.filter { YtdlpCommandBuilder.isSafeWireExtractorArg(it) }
                            ?.take(MAX_WIRE_EXTRACTOR_ARGS)
                            ?.ifEmpty { null },
                        target = cleanTarget,
                        useExtractors = fetch.useExtractors?.trim()?.takeIf { SAFE_WIRE_USE_EXTRACTORS.matches(it) },
                        headers = safeHeaders,
                    )
                }
                is FetchPlan.Direct -> {
                    val safeDirectUrl = validateProviderUrl(
                        fetch.url,
                        allowPrivateAddresses = allowPrivateAddresses,
                    ) ?: return@mapNotNull null
                    fetch.copy(
                        url = safeDirectUrl,
                        headers = sanitizeFetchHeaders(fetch.headers, allowPrivateAddresses),
                    )
                }
            }
            plan.copy(
                label = plan.label.trim().take(64).ifEmpty { plan.container.uppercase() },
                detail = plan.detail?.trim()?.take(500)?.ifEmpty { null },
                width = plan.width?.takeIf { it > 0 },
                height = plan.height?.takeIf { it > 0 },
                fps = plan.fps?.takeIf { it.isFinite() && it > 0.0 },
                audioBitrateKbps = plan.audioBitrateKbps?.takeIf { it.isFinite() && it > 0.0 },
                videoCodec = plan.videoCodec?.trim()?.take(32)?.ifEmpty { null },
                audioCodec = plan.audioCodec?.trim()?.take(32)?.ifEmpty { null },
                filesizeBytes = plan.filesizeBytes?.takeIf { it >= 0L },
                fetch = sanitizedFetch,
            )
        }.take(MAX_WIRE_PLANS_PER_ITEM)
        if (sanitizedPlans.isEmpty()) {
            return@mapNotNull null
        }
        val sanitizedTags = item.tags?.let { tags ->
            val artist = tags.artist?.trim()?.take(200)?.ifEmpty { null }
            val album = tags.album?.trim()?.take(200)?.ifEmpty { null }
            val track = tags.track?.trim()?.take(200)?.ifEmpty { null }
            if (artist == null && album == null && track == null) null
            else tags.copy(artist = artist, album = album, track = track)
        }
        item.copy(
            sourceId = item.sourceId?.trim()?.takeIf { it.isNotEmpty() }?.let { stableSourceId(it) },
            index = item.index.coerceAtLeast(0),
            title = item.title?.trim()?.take(500)?.ifEmpty { null },
            thumbnailUrl = validateProviderUrl(item.thumbnailUrl, allowPrivateAddresses = allowPrivateAddresses),
            thumbnailFallbackUrl = validateProviderUrl(item.thumbnailFallbackUrl, allowPrivateAddresses = allowPrivateAddresses),
            width = item.width?.takeIf { it > 0 },
            height = item.height?.takeIf { it > 0 },
            duration = item.duration?.takeIf { it.isFinite() && it >= 0.0 },
            filesizeBytes = item.filesizeBytes?.takeIf { it >= 0L },
            subtitles = sanitizedSubtitles,
            tags = sanitizedTags,
            plans = sanitizedPlans,
        )
    }.take(MAX_WIRE_ITEMS)
    if (sanitizedItems.isEmpty()) {
        throw seraError(
            SeraErrorCode.MEDIA_UNAVAILABLE,
            detail = "resolved media contained no valid items",
        )
    }
    return media.copy(
        provider = media.provider.trim().take(32),
        providerLabel = media.providerLabel.trim().take(64).ifEmpty { media.provider.take(64) },
        url = sanitizedMediaUrl,
        title = media.title.trim().take(500).ifEmpty { "Untitled" },
        description = media.description?.trim()?.take(5_000)?.ifEmpty { null },
        author = media.author?.trim()?.take(200)?.ifEmpty { null },
        authorUrl = validateProviderUrl(media.authorUrl, allowPrivateAddresses = allowPrivateAddresses),
        thumbnailUrl = validateProviderUrl(media.thumbnailUrl, allowPrivateAddresses = allowPrivateAddresses),
        duration = media.duration?.takeIf { it.isFinite() && it >= 0.0 },
        createdAt = media.createdAt?.trim()?.take(64)?.ifEmpty { null },
        remoteBackend = media.remoteBackend?.trim()?.take(64)?.ifEmpty { null },
        items = sanitizedItems,
    )
}
