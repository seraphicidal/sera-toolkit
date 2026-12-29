package dev.sera.node.extractor

import dev.sera.node.model.AudioExtractSpec
import dev.sera.node.model.FetchHeaders
import dev.sera.node.model.FetchPlan
import dev.sera.node.model.MediaTags
import dev.sera.node.model.NodeRuntimeConfig
import dev.sera.node.model.ProviderHotConfig
import dev.sera.node.model.ResolvedItem
import dev.sera.node.model.ResolvedMedia
import dev.sera.node.model.ResolvedPlan
import kotlinx.serialization.json.JsonPrimitive
import okhttp3.HttpUrl
import java.net.URLDecoder
import java.nio.charset.StandardCharsets
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import kotlin.math.abs

data class ExtractorResolveResult(
    val media: ResolvedMedia,
    val rawInfoJson: String? = null,
)

data class ExtractionExecutionContext(
    val runtimeConfig: NodeRuntimeConfig,
    val hotConfig: ProviderHotConfig?,
    val maxItemsPerJob: Int = 50,
    val resolveTimeoutMs: Long = 60_000L,
    val allowDegraded: Boolean = false,
    val requireSession: Boolean = false,
    val isCancelled: () -> Boolean = { false },
)

private val ISO_FORMATTER: DateTimeFormatter =
    DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'").withZone(ZoneOffset.UTC)

abstract class YtdlpBaseExtractor(
    protected val executor: MediaCommandExecutor,
) {
    abstract val id: String
    abstract val label: String
    abstract val hosts: List<String>

    open fun normalize(url: HttpUrl): HttpUrl = url

    protected open fun wantsPlaylist(url: HttpUrl): Boolean = false

    protected open fun wantsFlatPlaylist(url: HttpUrl): Boolean = false

    protected open fun multiItemType(url: HttpUrl): String = "collection"

    protected open fun extractorArgs(
        url: HttpUrl,
        context: ExtractionExecutionContext,
    ): List<String> = emptyList()

    protected open fun localOnlyExtractorArgs(
        url: HttpUrl,
        context: ExtractionExecutionContext,
    ): List<String> = emptyList()

    protected open fun extraYtdlpArgs(
        url: HttpUrl,
        context: ExtractionExecutionContext,
    ): List<String> = emptyList()

    protected open fun remoteComponents(
        url: HttpUrl,
        context: ExtractionExecutionContext,
    ): List<String> = emptyList()

    protected open fun useExtractors(
        url: HttpUrl,
        context: ExtractionExecutionContext,
    ): String? = null

    protected open fun requestHeaders(
        url: HttpUrl,
        context: ExtractionExecutionContext,
    ): FetchHeaders? = null

    protected open fun treatsSilentShortVideoAsGif(): Boolean = false

    open suspend fun resolve(
        url: HttpUrl,
        context: ExtractionExecutionContext,
    ): ExtractorResolveResult {
        var latestRawJson: String? = null
        val wrappedContext = context
        val ladder = strategiesWithRawCapture(url, wrappedContext) { raw -> latestRawJson = raw }
        if (ladder.size == 1) {
            val media = ladder[0].run()
            val hasYtdlpPlan = media.items.any { item -> item.plans.any { it.fetch is FetchPlan.Ytdlp } }
            return ExtractorResolveResult(
                media = media,
                rawInfoJson = if (hasYtdlpPlan) latestRawJson else null,
            )
        }
        val outcome = runStrategies(
            strategies = ladder,
            provider = id,
            includeDegraded = context.allowDegraded,
            isCancelled = context.isCancelled,
        )
        val media = if (outcome.attempts.isNotEmpty()) {
            val mergedMeta = (outcome.media.metadata.orEmpty() + ("extractionStrategy" to JsonPrimitive(outcome.strategy)))
            outcome.media.copy(metadata = mergedMeta)
        } else {
            outcome.media
        }
        val hasYtdlpPlan = media.items.any { item -> item.plans.any { it.fetch is FetchPlan.Ytdlp } }
        return ExtractorResolveResult(
            media = media,
            rawInfoJson = if (hasYtdlpPlan) latestRawJson else null,
        )
    }

    protected open fun strategiesWithRawCapture(
        url: HttpUrl,
        context: ExtractionExecutionContext,
        onRawJson: (String?) -> Unit,
    ): List<ExtractionStrategy> = listOf(
        ExtractionStrategy(
            id = "ytdlp",
            label = "the extractor",
            run = { runExtractor(url, context, onRawJson).media },
        ),
    )

    protected suspend fun runExtractor(
        url: HttpUrl,
        context: ExtractionExecutionContext,
        onRawJson: ((String?) -> Unit)? = null,
        enableJsRuntime: Boolean = true,
        skipManifests: Boolean = false,
    ): ExtractorResolveResult {
        val reqHeaders = requestHeaders(url, context)
        val parsed = executor.dumpInfo(
            url.toString(),
            YtdlpProbeOptions(
                playlist = wantsPlaylist(url),
                flatPlaylist = wantsFlatPlaylist(url),
                extractorArgs = extractorArgs(url, context) + localOnlyExtractorArgs(url, context),
                extraArgs = extraYtdlpArgs(url, context),
                remoteComponents = remoteComponents(url, context),
                useExtractors = useExtractors(url, context),
                headers = reqHeaders,
                timeoutMs = context.resolveTimeoutMs,
                maxEntries = context.maxItemsPerJob,
                allowPrivateAddresses = context.runtimeConfig.allowPrivateAddresses,
                enableJsRuntime = enableJsRuntime,
                skipManifests = skipManifests,
                isCancelled = context.isCancelled,
            ),
        )
        onRawJson?.invoke(parsed.rawJson)
        val media = toResolvedMedia(parsed.info, url, context)
        return ExtractorResolveResult(media = media, rawInfoJson = parsed.rawJson)
    }

    fun toResolvedMedia(
        info: YtdlpInfo,
        url: HttpUrl,
        context: ExtractionExecutionContext,
    ): ResolvedMedia {
        assertNotDrmProtected(info)
        val planOptions = PlanBuildOptions(
            maxFilesizeBytes = context.runtimeConfig.maxFilesizeBytes,
        )
        val allowPrivate = context.runtimeConfig.allowPrivateAddresses

        val entries = collectEntries(info).take(context.maxItemsPerJob)
        val rawItems = entries.mapIndexedNotNull { index, entry ->
            toItem(entry, index, planOptions, allowPrivate)
        }

        val args = extractorArgs(url, context)
        val useExt = useExtractors(url, context)
        val reqHeaders = requestHeaders(url, context)
        val items = if (args.isNotEmpty() || useExt != null || reqHeaders != null) {
            rawItems.map { item ->
                item.copy(
                    plans = item.plans.map { plan ->
                        when (val fetch = plan.fetch) {
                            is FetchPlan.Ytdlp -> plan.copy(
                                fetch = fetch.copy(
                                    extractorArgs = args.ifEmpty { fetch.extractorArgs },
                                    useExtractors = useExt ?: fetch.useExtractors,
                                    headers = fetch.headers ?: reqHeaders,
                                ),
                            )
                            is FetchPlan.Direct -> if (reqHeaders != null && fetch.headers == null) {
                                plan.copy(fetch = fetch.copy(headers = reqHeaders))
                            } else {
                                plan
                            }
                        }
                    },
                )
            }
        } else {
            rawItems
        }

        if (items.isEmpty()) {
            throw seraError(
                SeraErrorCode.MEDIA_UNAVAILABLE,
                message = "No downloadable media was found at that link.",
                hint = "If the post is public, it may use a format this server cannot read.",
                detail = "$id: 0 usable items from ${entries.size} entries",
            )
        }

        val duration = info.duration.asNum() ?: items.firstOrNull()?.duration
        val type = if (items.size > 1) multiItemType(url) else "single"
        val author = info.uploader.asStr()
            ?: info.channel.asStr()
            ?: info.creator.asStr()
            ?: info.uploader_id.asStr()
        val authorUrl = validateProviderUrl(
            info.uploader_url.asStr() ?: info.channel_url.asStr(),
            allowPrivateAddresses = allowPrivate,
        )
        val thumbnail = validateProviderUrl(pickThumbnail(info), allowPrivateAddresses = allowPrivate)
            ?: items.firstNotNullOfOrNull { it.thumbnailUrl }
        val createdAt = parseTimestamp(info)
        val description = info.description.asStr()?.let { truncateText(it, 500) }
        val resolvedUrl = validateProviderUrl(info.webpage_url.asStr(), allowPrivateAddresses = allowPrivate)
            ?: url.toString()
        val title = (info.title.asStr() ?: info.fulltitle.asStr() ?: fallbackTitle(url)).take(500)

        return ResolvedMedia(
            provider = id,
            providerLabel = label,
            url = resolvedUrl,
            type = type,
            title = title,
            description = description,
            author = author?.take(200),
            authorUrl = authorUrl,
            thumbnailUrl = thumbnail,
            duration = duration?.takeIf { it >= 0.0 },
            createdAt = createdAt,
            items = items.take(200),
            metadata = buildMetadata(info),
        )
    }

    protected fun toItem(
        entry: YtdlpInfo,
        index: Int,
        planOptions: PlanBuildOptions,
        allowPrivateAddresses: Boolean = false,
    ): ResolvedItem? {
        val kind = kindOf(entry)
        val formats = toUsableFormats(entryFormats(entry))
        val duration = entry.duration.asNum()?.takeIf { it >= 0.0 }
        val plans = ArrayList<ResolvedPlan>()

        when (kind) {
            "image" -> {
                val directUrl = validateProviderUrl(entry.url.asStr(), allowPrivateAddresses = allowPrivateAddresses)
                plans.addAll(buildImagePlans(entry, directUrl))
            }
            "gif" -> {
                val videoPlans = buildVideoPlans(formats, duration, planOptions)
                plans.addAll(buildGifPlans(true, videoPlans, duration, planOptions))
            }
            "video" -> {
                val videoPlans = buildVideoPlans(formats, duration, planOptions)
                plans.addAll(videoPlans)
                plans.addAll(buildAlternateContainerPlans(videoPlans.firstOrNull()))
                plans.addAll(buildAudioPlans(formats, duration, planOptions))
                val silent = formats.isNotEmpty() && formats.none { it.hasAudio }
                if (treatsSilentShortVideoAsGif() && silent) {
                    plans.addAll(buildGifPlans(false, videoPlans, duration, planOptions))
                }
            }
            "audio" -> {
                plans.addAll(buildAudioPlans(formats, duration, planOptions))
            }
        }

        if (plans.isEmpty() && formats.isEmpty()) {
            val flatTarget = validateProviderUrl(
                entry.webpage_url.asStr() ?: entry.url.asStr(),
                allowPrivateAddresses = allowPrivateAddresses,
            )
            if (flatTarget != null) {
                plans.addAll(buildFlatPlaylistFallbackPlans(flatTarget))
            }
        }

        if (plans.isEmpty()) return null

        val width = entry.width.asInt()?.takeIf { it > 0 } ?: plans.firstNotNullOfOrNull { it.width }
        val height = entry.height.asInt()?.takeIf { it > 0 } ?: plans.firstNotNullOfOrNull { it.height }
        val rawExt = entry.ext.asStr()
        val container = if (rawExt != null) {
            normalizeContainer(rawExt, plans.first().container)
        } else {
            plans.first().container
        }
        val thumbnailUrl = validateProviderUrl(pickThumbnail(entry), allowPrivateAddresses = allowPrivateAddresses)
        val thumbnailFallbackUrl = validateProviderUrl(entry.thumbnail.asStr(), allowPrivateAddresses = allowPrivateAddresses)
        val subtitles = if (kind == "video" || kind == "audio") subtitleTracks(entry).take(100) else emptyList()
        val title = entry.title.asStr()?.take(500)
        val filesize = (entry.filesize.asLong() ?: entry.filesize_approx.asLong())?.takeIf { it >= 0L }
        val sourceId = entry.id.asStr()?.take(200)
        val playlistIndex = entry.playlist_index.asInt()
        val resolvedIndex = if (playlistIndex != null && playlistIndex >= 1) playlistIndex - 1 else index
        val liveStatus = entry.live_status.asStr()
        val isLive = (entry.is_live.asBool() == true) ||
            liveStatus == "is_live" ||
            liveStatus == "is_upcoming"
        val artist = entry.artist.asStr()?.take(200)
        val album = entry.album.asStr()?.take(200)
        val track = entry.track.asStr()?.take(200)
        val tags = if (artist != null || album != null || track != null) {
            MediaTags(artist = artist, album = album, track = track)
        } else {
            null
        }

        return ResolvedItem(
            sourceId = sourceId,
            index = resolvedIndex,
            kind = kind,
            title = title,
            thumbnailUrl = thumbnailUrl,
            thumbnailFallbackUrl = if (thumbnailFallbackUrl != null && thumbnailFallbackUrl != thumbnailUrl) {
                thumbnailFallbackUrl
            } else {
                null
            },
            subtitles = subtitles.ifEmpty { null },
            tags = tags,
            width = width,
            height = height,
            duration = duration,
            container = container,
            filesizeBytes = filesize,
            isLive = if (isLive) true else null,
            plans = ensureRecommendations(plans).take(64),
        )
    }

    protected fun fallbackTitle(url: HttpUrl): String {
        val segment = url.pathSegments.lastOrNull { it.isNotEmpty() } ?: return label
        val decoded = try {
            URLDecoder.decode(segment, StandardCharsets.UTF_8.name())
        } catch (_: Exception) {
            segment
        }
        return decoded.replace(Regex("""[-_]+"""), " ")
    }

    private fun buildFlatPlaylistFallbackPlans(targetUrl: String): List<ResolvedPlan> = listOf(
        ResolvedPlan(
            kind = "video",
            container = "mp4",
            label = "1080p",
            detail = "MP4 \u00b7 up to 1080p",
            height = 1080,
            requiresConversion = false,
            recommended = true,
            fetch = FetchPlan.Ytdlp(
                selector = "bestvideo[height<=1080][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=1080]+bestaudio/best[height<=1080]/best",
                merge = "mp4",
                target = targetUrl,
            ),
        ),
        ResolvedPlan(
            kind = "video",
            container = "mp4",
            label = "720p",
            detail = "MP4 \u00b7 up to 720p",
            height = 720,
            requiresConversion = false,
            recommended = false,
            fetch = FetchPlan.Ytdlp(
                selector = "bestvideo[height<=720][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=720]+bestaudio/best[height<=720]/best",
                merge = "mp4",
                target = targetUrl,
            ),
        ),
        ResolvedPlan(
            kind = "video",
            container = "mp4",
            label = "480p",
            detail = "MP4 \u00b7 up to 480p",
            height = 480,
            requiresConversion = false,
            recommended = false,
            fetch = FetchPlan.Ytdlp(
                selector = "bestvideo[height<=480][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=480]+bestaudio/best[height<=480]/best",
                merge = "mp4",
                target = targetUrl,
            ),
        ),
        ResolvedPlan(
            kind = "audio",
            container = "mp3",
            label = "MP3",
            detail = "192 kbps \u00b7 audio",
            audioBitrateKbps = 192.0,
            requiresConversion = true,
            recommended = true,
            fetch = FetchPlan.Ytdlp(
                selector = "bestaudio/best",
                audio = AudioExtractSpec(format = "mp3", quality = "192K"),
                target = targetUrl,
            ),
        ),
        ResolvedPlan(
            kind = "audio",
            container = "m4a",
            label = "M4A",
            detail = "Original quality \u00b7 AAC",
            requiresConversion = false,
            recommended = false,
            fetch = FetchPlan.Ytdlp(
                selector = "bestaudio[acodec^=mp4a]/bestaudio/best",
                audio = AudioExtractSpec(format = "m4a", quality = "0"),
                target = targetUrl,
            ),
        ),
    )
}

fun collectEntries(info: YtdlpInfo): List<YtdlpInfo> {
    val entries = info.entries?.filterNotNull()
    if (entries.isNullOrEmpty()) return listOf(info)
    val out = ArrayList<YtdlpInfo>(entries.size)
    for (entry in entries) {
        val nested = entry.entries?.filterNotNull()
        if (!nested.isNullOrEmpty()) {
            out.addAll(nested)
        } else {
            out.add(entry)
        }
    }
    return out.ifEmpty { listOf(info) }
}

fun pickThumbnail(info: YtdlpInfo): String? {
    val direct = info.thumbnail.asStr()
    val candidates = info.thumbnails.orEmpty()
        .filterNotNull()
        .filter { !it.url.isNullOrBlank() }
    if (candidates.isEmpty()) return direct

    fun score(t: YtdlpThumbnail): Double {
        val width = t.width.asNum() ?: 0.0
        val distance = abs(width - 640.0)
        val preference = t.preference.asNum() ?: 0.0
        return preference * 1000.0 - distance
    }
    return candidates.maxByOrNull { score(it) }?.url ?: direct
}

fun parseTimestamp(info: YtdlpInfo): String? {
    val epoch = info.timestamp.asNum() ?: info.release_timestamp.asNum()
    if (epoch != null && epoch.isFinite() && epoch > 0.0 && epoch < 8_640_000_000_000.0) {
        return ISO_FORMATTER.format(Instant.ofEpochMilli((epoch * 1000.0).toLong()))
    }
    val uploadDate = info.upload_date.asStr()
    if (uploadDate != null && Regex("""^\d{8}$""").matches(uploadDate)) {
        return "${uploadDate.substring(0, 4)}-${uploadDate.substring(4, 6)}-${uploadDate.substring(6, 8)}T00:00:00.000Z"
    }
    return null
}

fun buildMetadata(info: YtdlpInfo): Map<String, JsonPrimitive>? {
    val metadata = LinkedHashMap<String, JsonPrimitive>()
    val views = info.view_count.asLong()
    val likes = info.like_count.asLong()
    if (views != null && views != 0L) metadata["viewCount"] = JsonPrimitive(views)
    if (likes != null && likes != 0L) metadata["likeCount"] = JsonPrimitive(likes)
    if (info.was_live.asBool() == true) metadata["wasLive"] = JsonPrimitive(true)
    val extractor = info.extractor_key.asStr() ?: info.extractor.asStr()
    if (extractor != null) metadata["extractor"] = JsonPrimitive(extractor)
    return if (metadata.isEmpty()) null else metadata
}
