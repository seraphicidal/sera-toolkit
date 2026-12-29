package dev.sera.node.extractor

import dev.sera.node.model.ConversionSpec
import dev.sera.node.model.FetchPlan
import dev.sera.node.model.ResolvedItem
import dev.sera.node.model.ResolvedMedia
import dev.sera.node.model.ResolvedPlan
import kotlinx.serialization.json.JsonPrimitive
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import java.net.URLDecoder
import java.nio.charset.StandardCharsets
import java.util.Base64

private val BLOCKED_CLOUD_CONTENT_TYPES = setOf(
    "text/html",
    "text/plain",
    "application/xhtml+xml",
    "image/svg+xml",
    "application/javascript",
    "text/javascript",
    "application/xml",
    "text/xml",
)

private val VIDEO_EXTS = setOf("mp4", "m4v", "mov", "webm", "mkv", "avi", "flv", "ts", "m3u8", "mpd")
private val ARCHIVE_DOC_EXTS = setOf("pdf", "iso", "zip", "tar", "7z", "apk", "dmg", "exe", "epub")

private val ARCHIVE_DOC_MIMES = mapOf(
    "application/pdf" to "pdf",
    "application/x-pdf" to "pdf",
    "application/zip" to "zip",
    "application/x-zip-compressed" to "zip",
    "application/x-tar" to "tar",
    "application/tar" to "tar",
    "application/x-gtar" to "tar",
    "application/x-7z-compressed" to "7z",
    "application/vnd.android.package-archive" to "apk",
    "application/x-apple-diskimage" to "dmg",
    "application/x-iso9660-image" to "iso",
    "application/x-cd-image" to "iso",
    "application/x-msdownload" to "exe",
    "application/x-msdos-program" to "exe",
    "application/x-executable" to "exe",
    "application/vnd.microsoft.portable-executable" to "exe",
    "application/epub+zip" to "epub",
)

private val MIME_TO_CONTAINER = mapOf(
    "video/mp4" to "mp4",
    "video/webm" to "webm",
    "video/quicktime" to "mov",
    "video/x-matroska" to "mkv",
    "audio/mpeg" to "mp3",
    "audio/mp4" to "m4a",
    "audio/aac" to "aac",
    "audio/opus" to "opus",
    "audio/ogg" to "ogg",
    "audio/wav" to "wav",
    "audio/x-wav" to "wav",
    "audio/flac" to "flac",
    "image/jpeg" to "jpg",
    "image/png" to "png",
    "image/webp" to "webp",
    "image/avif" to "avif",
    "image/gif" to "gif",
) + ARCHIVE_DOC_MIMES

private val GDRIVE_FORM_REGEX = Regex(
    """<form\b[^>]*(?:id=["']download-form["']|action=["'][^"']*download[^"']*["'])[^>]*>(.*?)</form>""",
    setOf(RegexOption.IGNORE_CASE, RegexOption.DOT_MATCHES_ALL),
)
private val FORM_ACTION_REGEX = Regex("""\baction=["']([^"']+)["']""", RegexOption.IGNORE_CASE)
private val INPUT_TAG_REGEX = Regex("""<input\b([^>]*)/?>""", RegexOption.IGNORE_CASE)
private val ATTR_NAME_REGEX = Regex("""\bname=["']([^"']+)["']""", RegexOption.IGNORE_CASE)
private val ATTR_VALUE_REGEX = Regex("""\bvalue=["']([^"']*)["']""", RegexOption.IGNORE_CASE)

private val MEDIAFIRE_SCRAMBLED_REGEX = Regex("""\bdata-scrambled-url=["']([^"']+)["']""", RegexOption.IGNORE_CASE)
private val MEDIAFIRE_DIRECT_REGEX = Regex("""https?://download[0-9]*\.mediafire\.com/[^\s"'<>]+""", RegexOption.IGNORE_CASE)
private val MEDIAFIRE_DOWNLOAD_HOST_REGEX = Regex("""^download[0-9]*\.mediafire\.com$""", RegexOption.IGNORE_CASE)
private val HEAD_FALLBACK_STATUSES = setOf(403, 405, 501)

fun classifyDirectMedia(contentType: String, extension: String): String {
    val ct = contentType.lowercase()
    val ext = extension.lowercase()
    if (ct == "image/gif" || (ct.isEmpty() && ext == "gif")) return "gif"
    if ((ct.startsWith("image/") && !ct.contains("svg")) || (ct.isEmpty() && ext != "svg" && ext in IMAGE_EXTENSIONS)) {
        return "image"
    }
    if (ct.startsWith("video/") || (ct.isEmpty() && ext in VIDEO_EXTS)) return "video"
    if (ct.startsWith("audio/") || (ct.isEmpty() && ext in AUDIO_EXTENSIONS)) return "audio"
    if (ct in ARCHIVE_DOC_MIMES || (ct.isEmpty() && ext in ARCHIVE_DOC_EXTS)) return "file"
    if (ct == "application/octet-stream" || ct == "binary/octet-stream") {
        if (ext in VIDEO_EXTS) return "video"
        if (ext in AUDIO_EXTENSIONS) return "audio"
        if (ext in IMAGE_EXTENSIONS) return "image"
        if (ext in ARCHIVE_DOC_EXTS) return "file"
    }
    if (ct.contains("mpegurl") || ct.contains("dash+xml")) return "video"
    return "unknown"
}

fun normalizeDirectContainer(contentType: String, extension: String): String {
    val ct = contentType.lowercase()
    val mapped = MIME_TO_CONTAINER[ct]
    if (mapped != null) return mapped
    return normalizeContainer(extension, "bin")
}

internal suspend fun probeHead(
    httpFetcher: HttpFetcher,
    url: HttpUrl,
    allowPrivateAddresses: Boolean,
    timeoutMs: Long,
    isCancelled: () -> Boolean,
): HttpHeadResponse {
    val head = httpFetcher.head(
        url = url,
        allowPrivateAddresses = allowPrivateAddresses,
        timeoutMs = timeoutMs,
        isCancelled = isCancelled,
    )
    if (head.status !in HEAD_FALLBACK_STATUSES) {
        return head
    }
    return httpFetcher.probeGet(
        url = url,
        allowPrivateAddresses = allowPrivateAddresses,
        timeoutMs = timeoutMs,
        isCancelled = isCancelled,
    )
}

private fun filenameFromUrl(rawUrl: String, fallback: String): String {
    val parsed = rawUrl.toHttpUrlOrNull() ?: return fallback
    val segment = parsed.pathSegments.lastOrNull { it.isNotEmpty() } ?: return fallback
    return try {
        URLDecoder.decode(segment, StandardCharsets.UTF_8.name())
    } catch (_: Exception) {
        segment
    }
}

fun extractGoogleDriveConfirmUrl(html: String, base: HttpUrl): HttpUrl? {
    val formMatch = GDRIVE_FORM_REGEX.find(html) ?: return null
    val formTag = formMatch.value
    val formInner = formMatch.groupValues[1]
    val action = FORM_ACTION_REGEX.find(formTag)?.groupValues?.get(1)?.let { decodeHtmlEntities(it) } ?: return null
    val resolved = base.resolve(action) ?: return null
    val host = resolved.host.lowercase()
    if (host != "drive.google.com" && !host.endsWith(".google.com") && !host.endsWith(".googleusercontent.com")) {
        return null
    }
    val builder = resolved.newBuilder()
    var hasConfirm = resolved.queryParameter("confirm") != null
    for (inputMatch in INPUT_TAG_REGEX.findAll(formInner)) {
        val attrs = inputMatch.groupValues[1]
        val name = ATTR_NAME_REGEX.find(attrs)?.groupValues?.get(1) ?: continue
        val value = ATTR_VALUE_REGEX.find(attrs)?.groupValues?.get(1)?.let { decodeHtmlEntities(it) } ?: continue
        builder.setQueryParameter(name, value)
        if (name == "confirm") hasConfirm = true
    }
    if (!hasConfirm) {
        builder.setQueryParameter("confirm", "t")
    }
    return builder.build()
}

fun extractMediaFireDirectUrl(html: String): String? {
    val scrambled = MEDIAFIRE_SCRAMBLED_REGEX.find(html)?.groupValues?.get(1)
    if (!scrambled.isNullOrBlank()) {
        val decoded = runCatching {
            String(Base64.getDecoder().decode(scrambled.trim()), Charsets.UTF_8).trim()
        }.getOrNull()
        if (decoded != null && (decoded.startsWith("http://", ignoreCase = true) || decoded.startsWith("https://", ignoreCase = true))) {
            val parsed = decoded.toHttpUrlOrNull()
            val host = parsed?.host?.lowercase()
            if (host != null && (host == "mediafire.com" || host.endsWith(".mediafire.com"))) {
                return decoded
            }
        }
    }
    return MEDIAFIRE_DIRECT_REGEX.find(html)?.value?.trim()
}

private fun buildCloudMedia(
    providerId: String,
    providerLabel: String,
    sourceUrl: HttpUrl,
    downloadUrl: String,
    filename: String,
    contentType: String?,
    contentLength: Long?,
    maxFilesizeBytes: Long,
): ResolvedMedia {
    val cleanType = contentType?.substringBefore(';')?.trim()?.lowercase().orEmpty()
    if (cleanType in BLOCKED_CLOUD_CONTENT_TYPES) {
        throw seraError(
            SeraErrorCode.UNSUPPORTED_SOURCE,
            message = "That link doesn't point to a downloadable file.",
            detail = "$providerId: received $cleanType",
        )
    }
    if (contentLength != null && contentLength > maxFilesizeBytes) {
        throw seraError(SeraErrorCode.TOO_LARGE, detail = "$contentLength bytes exceeds limit")
    }
    val fileExt = filename.substringAfterLast('.', "").lowercase().takeIf { it.isNotEmpty() && it.length <= 5 }
        ?: downloadUrl.toHttpUrlOrNull()?.let { urlExtension(it) }
        ?: ""
    val classified = classifyDirectMedia(cleanType, fileExt)
    val kind = if (classified == "unknown") "file" else classified
    val container = normalizeDirectContainer(cleanType, fileExt)
    val stem = filename.replace(Regex("""\.[^.]+$"""), "")
    val title = sanitizeStem(stem, providerLabel)

    val plans = ArrayList<ResolvedPlan>()
    plans.add(
        ResolvedPlan(
            kind = kind,
            container = container,
            label = "Original",
            detail = joinDetail(
                container.uppercase(),
                contentLength?.let { formatBytes(it.toDouble()) },
            ),
            filesizeBytes = contentLength,
            requiresConversion = false,
            recommended = true,
            fetch = FetchPlan.Direct(url = downloadUrl),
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
                fetch = FetchPlan.Direct(url = downloadUrl),
                convert = ConversionSpec.Audio(container = "mp3", bitrateKbps = 320),
            ),
        )
        plans.add(
            ResolvedPlan(
                kind = "audio",
                container = "m4a",
                label = "M4A",
                detail = "256 kbps \u00b7 extracted",
                audioBitrateKbps = 256.0,
                requiresConversion = true,
                recommended = false,
                fetch = FetchPlan.Direct(url = downloadUrl),
                convert = ConversionSpec.Audio(container = "m4a", bitrateKbps = 256),
            ),
        )
    } else if (kind == "gif") {
        plans.add(
            ResolvedPlan(
                kind = "video",
                container = "mp4",
                label = "MP4",
                detail = "Converted from GIF \u00b7 H.264",
                requiresConversion = true,
                recommended = false,
                fetch = FetchPlan.Direct(url = downloadUrl),
                convert = ConversionSpec.Video(container = "mp4"),
            ),
        )
        plans.add(
            ResolvedPlan(
                kind = "video",
                container = "webm",
                label = "WebM",
                detail = "Converted from GIF \u00b7 VP9",
                requiresConversion = true,
                recommended = false,
                fetch = FetchPlan.Direct(url = downloadUrl),
                convert = ConversionSpec.Video(container = "webm"),
            ),
        )
    }

    val item = ResolvedItem(
        sourceId = stableSourceId(downloadUrl),
        index = 0,
        kind = kind,
        title = title,
        container = container,
        filesizeBytes = contentLength?.takeIf { it >= 0L },
        plans = ensureRecommendations(plans),
    )

    return ResolvedMedia(
        provider = providerId,
        providerLabel = providerLabel.take(64),
        url = sourceUrl.toString(),
        type = "single",
        title = title.take(500),
        author = sourceUrl.host.take(200),
        items = listOf(item),
        metadata = mapOf("contentType" to JsonPrimitive(cleanType.ifEmpty { "application/octet-stream" })),
    )
}

class GoogleDriveExtractor(
    executor: MediaCommandExecutor,
    private val httpFetcher: HttpFetcher,
) : YtdlpBaseExtractor(executor) {

    override val id: String = "gdrive"
    override val label: String = "Google Drive"
    override val hosts: List<String> = GDRIVE_HOSTS

    override fun normalize(url: HttpUrl): HttpUrl = normalizeUrl(url)

    override suspend fun resolve(
        url: HttpUrl,
        context: ExtractionExecutionContext,
    ): ExtractorResolveResult {
        val fileId = extractGoogleDriveId(url)
            ?: throw seraError(SeraErrorCode.UNSUPPORTED_SOURCE, detail = "gdrive: missing file id")
        var downloadTarget = "https://drive.usercontent.google.com/download".toHttpUrl()
            .newBuilder()
            .addQueryParameter("id", fileId)
            .addQueryParameter("export", "download")
            .addQueryParameter("confirm", "t")
            .build()

        val allowPrivate = context.runtimeConfig.allowPrivateAddresses
        var head = probeHead(
            httpFetcher = httpFetcher,
            url = downloadTarget,
            allowPrivateAddresses = allowPrivate,
            timeoutMs = context.resolveTimeoutMs,
            isCancelled = context.isCancelled,
        )
        if (head.status >= 400) {
            throw seraError(
                if (head.status == 404) SeraErrorCode.MEDIA_UNAVAILABLE else SeraErrorCode.NETWORK_ERROR,
                detail = "gdrive HEAD ${head.status}",
            )
        }

        if (head.contentType?.lowercase()?.contains("text/html") == true) {
            val page = httpFetcher.fetchText(
                url = downloadTarget,
                maxBytes = 512L * 1024L,
                allowPrivateAddresses = allowPrivate,
                timeoutMs = context.resolveTimeoutMs,
                isCancelled = context.isCancelled,
            )
            val base = page.url.toHttpUrlOrNull() ?: downloadTarget
            val confirmed = extractGoogleDriveConfirmUrl(page.body, base)
                ?: throw seraError(
                    SeraErrorCode.PRIVATE_CONTENT,
                    detail = "gdrive: file requires sign-in or confirmation could not be bypassed",
                )
            downloadTarget = confirmed
            head = probeHead(
                httpFetcher = httpFetcher,
                url = downloadTarget,
                allowPrivateAddresses = allowPrivate,
                timeoutMs = context.resolveTimeoutMs,
                isCancelled = context.isCancelled,
            )
            if (head.status >= 400) {
                throw seraError(
                    if (head.status == 404) SeraErrorCode.MEDIA_UNAVAILABLE else SeraErrorCode.NETWORK_ERROR,
                    detail = "gdrive confirmed HEAD ${head.status}",
                )
            }
        }

        val finalUrl = head.url.ifEmpty { downloadTarget.toString() }
        val filename = filenameFromUrl(finalUrl, "gdrive-$fileId")
        val media = buildCloudMedia(
            providerId = id,
            providerLabel = label,
            sourceUrl = url,
            downloadUrl = finalUrl,
            filename = filename,
            contentType = head.contentType,
            contentLength = head.contentLength,
            maxFilesizeBytes = context.runtimeConfig.maxFilesizeBytes,
        )
        return ExtractorResolveResult(media = media)
    }
}

class DropboxExtractor(
    executor: MediaCommandExecutor,
    private val httpFetcher: HttpFetcher,
) : YtdlpBaseExtractor(executor) {

    override val id: String = "dropbox"
    override val label: String = "Dropbox"
    override val hosts: List<String> = DROPBOX_HOSTS

    override fun normalize(url: HttpUrl): HttpUrl {
        val builder = url.newBuilder()
        if (hostMatches(url.host, "dropbox.com")) {
            builder.removeAllQueryParameters("raw")
            builder.setQueryParameter("dl", "1")
        }
        return normalizeUrl(builder.build())
    }

    override suspend fun resolve(
        url: HttpUrl,
        context: ExtractionExecutionContext,
    ): ExtractorResolveResult {
        val normalized = normalize(url)
        val head = probeHead(
            httpFetcher = httpFetcher,
            url = normalized,
            allowPrivateAddresses = context.runtimeConfig.allowPrivateAddresses,
            timeoutMs = context.resolveTimeoutMs,
            isCancelled = context.isCancelled,
        )
        if (head.status >= 400) {
            throw seraError(
                if (head.status == 404) SeraErrorCode.MEDIA_UNAVAILABLE else SeraErrorCode.NETWORK_ERROR,
                detail = "dropbox HEAD ${head.status}",
            )
        }
        val finalUrl = head.url.ifEmpty { normalized.toString() }
        val filename = filenameFromUrl(url.toString(), filenameFromUrl(finalUrl, "dropbox-file"))
        val media = buildCloudMedia(
            providerId = id,
            providerLabel = label,
            sourceUrl = url,
            downloadUrl = finalUrl,
            filename = filename,
            contentType = head.contentType,
            contentLength = head.contentLength,
            maxFilesizeBytes = context.runtimeConfig.maxFilesizeBytes,
        )
        return ExtractorResolveResult(media = media)
    }
}

class MediaFireExtractor(
    executor: MediaCommandExecutor,
    private val httpFetcher: HttpFetcher,
) : YtdlpBaseExtractor(executor) {

    override val id: String = "mediafire"
    override val label: String = "MediaFire"
    override val hosts: List<String> = MEDIAFIRE_HOSTS

    override fun normalize(url: HttpUrl): HttpUrl = normalizeUrl(url)

    override suspend fun resolve(
        url: HttpUrl,
        context: ExtractionExecutionContext,
    ): ExtractorResolveResult {
        val allowPrivate = context.runtimeConfig.allowPrivateAddresses
        val directUrl = if (MEDIAFIRE_DOWNLOAD_HOST_REGEX.matches(url.host)) {
            url
        } else {
            val page = httpFetcher.fetchText(
                url = url,
                maxBytes = 2L * 1024L * 1024L,
                allowPrivateAddresses = allowPrivate,
                timeoutMs = context.resolveTimeoutMs,
                isCancelled = context.isCancelled,
            )
            val extracted = extractMediaFireDirectUrl(page.body)
                ?: throw seraError(
                    SeraErrorCode.MEDIA_UNAVAILABLE,
                    detail = "mediafire: direct download URL not found on page",
                )
            parseUserUrl(extracted, allowPrivateAddresses = allowPrivate).url
        }

        val head = probeHead(
            httpFetcher = httpFetcher,
            url = directUrl,
            allowPrivateAddresses = allowPrivate,
            timeoutMs = context.resolveTimeoutMs,
            isCancelled = context.isCancelled,
        )
        if (head.status >= 400) {
            throw seraError(
                if (head.status == 404) SeraErrorCode.MEDIA_UNAVAILABLE else SeraErrorCode.NETWORK_ERROR,
                detail = "mediafire HEAD ${head.status}",
            )
        }
        val finalUrl = head.url.ifEmpty { directUrl.toString() }
        val filename = filenameFromUrl(finalUrl, filenameFromUrl(url.toString(), "mediafire-file"))
        val media = buildCloudMedia(
            providerId = id,
            providerLabel = label,
            sourceUrl = url,
            downloadUrl = finalUrl,
            filename = filename,
            contentType = head.contentType,
            contentLength = head.contentLength,
            maxFilesizeBytes = context.runtimeConfig.maxFilesizeBytes,
        )
        return ExtractorResolveResult(media = media)
    }
}

class MegaExtractor(
    executor: MediaCommandExecutor,
) : YtdlpBaseExtractor(executor) {

    override val id: String = "mega"
    override val label: String = "MEGA"
    override val hosts: List<String> = MEGA_HOSTS

    override fun normalize(url: HttpUrl): HttpUrl = normalizeUrl(url)

    override fun useExtractors(
        url: HttpUrl,
        context: ExtractionExecutionContext,
    ): String = "default"
}
