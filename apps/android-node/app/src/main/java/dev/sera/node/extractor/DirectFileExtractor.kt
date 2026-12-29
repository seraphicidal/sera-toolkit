package dev.sera.node.extractor

import dev.sera.node.model.AudioExtractSpec
import dev.sera.node.model.ConversionSpec
import dev.sera.node.model.FetchPlan
import dev.sera.node.model.ResolvedItem
import dev.sera.node.model.ResolvedMedia
import dev.sera.node.model.ResolvedPlan
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.json.JsonPrimitive
import okhttp3.HttpUrl
import java.net.URLDecoder
import java.nio.charset.StandardCharsets

class DirectFileExtractor(
    executor: MediaCommandExecutor,
    private val httpFetcher: HttpFetcher,
) : YtdlpBaseExtractor(executor) {

    override val id: String = "direct"
    override val label: String = "Direct file"
    override val hosts: List<String> = emptyList()

    override fun normalize(url: HttpUrl): HttpUrl = normalizeUrl(url)

    override suspend fun resolve(
        url: HttpUrl,
        context: ExtractionExecutionContext,
    ): ExtractorResolveResult {
        val head = probeHead(
            httpFetcher = httpFetcher,
            url = url,
            allowPrivateAddresses = context.runtimeConfig.allowPrivateAddresses,
            timeoutMs = context.resolveTimeoutMs,
            isCancelled = context.isCancelled,
        )
        if (head.status >= 400) {
            throw seraError(
                if (head.status == 404) SeraErrorCode.MEDIA_UNAVAILABLE else SeraErrorCode.NETWORK_ERROR,
                detail = "HEAD ${head.status}",
            )
        }
        val extension = urlExtension(url).orEmpty()
        val contentType = head.contentType?.substringBefore(';')?.trim()?.lowercase().orEmpty()
        val kind = classifyDirectMedia(contentType, extension)
        if (kind == "unknown") {
            throw seraError(
                SeraErrorCode.UNSUPPORTED_SOURCE,
                message = "That link doesn't point to a media file.",
                detail = "content-type ${contentType.ifEmpty { "(none)" }} for .$extension",
            )
        }
        if (head.contentLength != null && head.contentLength > context.runtimeConfig.maxFilesizeBytes) {
            throw seraError(SeraErrorCode.TOO_LARGE, detail = "${head.contentLength} bytes exceeds limit")
        }

        val isManifest = extension == "m3u8" ||
            extension == "mpd" ||
            contentType.contains("mpegurl") ||
            contentType.contains("dash+xml")
        val container = if (isManifest) "mp4" else normalizeDirectContainer(contentType, extension)
        val rawSegment = url.pathSegments.lastOrNull { it.isNotEmpty() } ?: "file"
        val filename = try {
            URLDecoder.decode(rawSegment, StandardCharsets.UTF_8.name())
        } catch (error: Exception) {
            if (error is CancellationException) throw error
            rawSegment
        }
        val title = sanitizeStem(filename.replace(Regex("""\.[^.]+$"""), ""), "Media file")
        val targetUrl = head.url.ifEmpty { url.toString() }

        val plans = ArrayList<ResolvedPlan>()
        plans.add(
            ResolvedPlan(
                kind = kind,
                container = container,
                label = "Original",
                detail = joinDetail(
                    container.uppercase(),
                    head.contentLength?.let { formatBytes(it.toDouble()) },
                ),
                filesizeBytes = head.contentLength,
                requiresConversion = false,
                recommended = true,
                fetch = if (isManifest) {
                    FetchPlan.Ytdlp(
                        selector = "bestvideo+bestaudio/best",
                        merge = "mp4",
                        target = targetUrl,
                        useExtractors = "default",
                    )
                } else {
                    FetchPlan.Direct(url = targetUrl)
                },
            ),
        )

        if (kind == "video") {
            plans.add(directAudioPlan("mp3", "MP3", 320, targetUrl, isManifest))
            plans.add(directAudioPlan("m4a", "M4A", 256, targetUrl, isManifest))
            plans.add(directAudioPlan("wav", "WAV", null, targetUrl, isManifest))
        }
        if (kind == "gif") {
            plans.add(directConvertedVideoPlan("mp4", "MP4", targetUrl))
            plans.add(directConvertedVideoPlan("webm", "WebM", targetUrl))
        }

        val item = ResolvedItem(
            sourceId = "file",
            index = 0,
            kind = kind,
            title = title,
            container = container,
            filesizeBytes = head.contentLength,
            plans = ensureRecommendations(plans),
        )

        val media = ResolvedMedia(
            provider = id,
            providerLabel = label,
            url = url.toString(),
            type = "single",
            title = title,
            author = url.host,
            items = listOf(item),
            metadata = mapOf("contentType" to JsonPrimitive(contentType.ifEmpty { "unknown" })),
        )
        return ExtractorResolveResult(media = media)
    }

    private fun directAudioPlan(
        container: String,
        label: String,
        bitrate: Int?,
        url: String,
        isManifest: Boolean,
    ): ResolvedPlan =
        ResolvedPlan(
            kind = "audio",
            container = container,
            label = label,
            detail = if (bitrate != null) "$bitrate kbps \u00b7 extracted" else "Lossless \u00b7 extracted",
            audioBitrateKbps = bitrate?.toDouble(),
            requiresConversion = true,
            recommended = container == "mp3",
            fetch = if (isManifest) {
                FetchPlan.Ytdlp(
                    selector = "bestaudio/best",
                    audio = AudioExtractSpec(
                        format = container,
                        quality = if (bitrate != null) "${bitrate}K" else "0",
                    ),
                    target = url,
                    useExtractors = "default",
                )
            } else {
                FetchPlan.Direct(url = url)
            },
            convert = if (isManifest) null else ConversionSpec.Audio(container = container, bitrateKbps = bitrate),
        )

    private fun directConvertedVideoPlan(
        container: String,
        label: String,
        url: String,
    ): ResolvedPlan =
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
}
