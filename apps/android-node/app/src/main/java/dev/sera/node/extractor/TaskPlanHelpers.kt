package dev.sera.node.extractor

import dev.sera.node.model.ConversionSpec
import dev.sera.node.model.FetchPlan
import dev.sera.node.model.NodeRuntimeConfig
import dev.sera.node.model.RemoteSubtitleSpec
import dev.sera.node.model.RemoteTask
import dev.sera.node.model.RemoteTrimRange
import dev.sera.node.model.ResolvedItem
import dev.sera.node.model.ResolvedMedia
import dev.sera.node.model.ResolvedPlan
import dev.sera.node.model.planKey
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import java.io.File
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.util.concurrent.TimeUnit
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToLong

private const val DEFAULT_MAX_DURATION_SECONDS = 4 * 60 * 60
private val VALID_SUBTITLE_LANG = Regex("""^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$""")
private val VALID_AUDIO_ID = Regex("""^[A-Za-z0-9_.-]+$""")
private val VALID_SINGLE_FORMAT_ID = Regex("""^[A-Za-z0-9_.-]+$""")
private val SAFE_DIRECT_FORMAT_HEADERS = setOf("user-agent", "referer", "origin", "accept", "accept-language")
private val DIRECT_AUDIO_CONTAINERS = setOf("mp3", "m4a", "opus", "wav", "flac")
private val QUALITY_KBPS_REGEX = Regex("""^(\d{2,4})[Kk]$""")

private fun parseAudioBitrateKbps(planBitrate: Double?, quality: String?): Int? {
    if (planBitrate != null && planBitrate.isFinite() && planBitrate >= 32.0) {
        return planBitrate.roundToLong().toInt().coerceIn(32, 512)
    }
    val raw = quality?.trim() ?: return null
    val match = QUALITY_KBPS_REGEX.matchEntire(raw) ?: return null
    return match.groupValues[1].toIntOrNull()?.takeIf { it in 32..512 }
}

data class TaskSelection(
    val itemIndex: Int,
    val sourceId: String? = null,
    val planKey: String,
)

data class MatchedSelection(
    val item: ResolvedItem,
    val plan: ResolvedPlan,
)

internal data class DirectFormatCandidate(
    val url: String,
    val headers: Map<String, String>,
    val sourceExt: String? = null,
    val deferredConversion: ConversionSpec.Audio? = null,
)

fun taskSelections(task: RemoteTask, itemCount: Int): List<TaskSelection> {
    val keys = task.planKeys.orEmpty()
    val items = task.items
    return keys.mapIndexed { position, key ->
        val item = if (items != null && items.size == keys.size) items[position] else null
        if (item != null) {
            TaskSelection(itemIndex = item.index, sourceId = item.sourceId, planKey = key)
        } else {
            TaskSelection(
                itemIndex = if (itemCount > position) position else 0,
                planKey = key,
            )
        }
    }
}

internal fun resolvePlaylistItem(
    resolved: ResolvedMedia,
    item: ResolvedItem,
    fetchPlan: FetchPlan.Ytdlp?,
): Int? {
    if (!fetchPlan?.target.isNullOrBlank()) return null
    return if (resolved.items.size > 1 || item.index > 0) item.index + 1 else null
}

fun matchSelection(resolved: ResolvedMedia, selection: TaskSelection): MatchedSelection {
    val item = (if (!selection.sourceId.isNullOrEmpty()) {
        resolved.items.firstOrNull { it.sourceId == selection.sourceId }
    } else {
        null
    }) ?: resolved.items.firstOrNull { it.index == selection.itemIndex }
        ?: resolved.items.getOrNull(selection.itemIndex)

    if (item == null) {
        throw seraError(
            SeraErrorCode.EXPIRED,
            message = "That item is no longer part of this post.",
            detail = "item ${selection.itemIndex} not found among ${resolved.items.size}",
        )
    }

    val plan = item.plans.firstOrNull { planKey(it) == selection.planKey }
        ?: throw seraError(
            SeraErrorCode.EXPIRED,
            message = "The quality you chose is no longer available.",
            hint = "Analyze the link again to see the current options.",
            detail = "plan ${selection.planKey} missing",
        )
    return MatchedSelection(item = item, plan = plan)
}

fun validateTaskTrim(trim: RemoteTrimRange?): RemoteTrimRange? {
    if (trim == null) return null
    val valid = trim.start.isFinite() &&
        trim.start >= 0.0 &&
        (trim.end == null || (trim.end.isFinite() && trim.end > trim.start))
    if (!valid) throw seraError(SeraErrorCode.INVALID_URL, detail = "node: malformed trim")
    return trim
}

fun validateTaskSubtitles(subtitles: RemoteSubtitleSpec?): RemoteSubtitleSpec? {
    if (subtitles == null) return null
    val valid = VALID_SUBTITLE_LANG.matches(subtitles.lang) &&
        subtitles.format in setOf("srt", "vtt", "embed") &&
        !(subtitles.only && subtitles.format == "embed")
    if (!valid) throw seraError(SeraErrorCode.INVALID_URL, detail = "node: malformed subtitles")
    return subtitles
}

internal fun assertWithinLimits(matched: List<MatchedSelection>, config: NodeRuntimeConfig) {
    var total = 0L
    for ((item, plan) in matched) {
        if (item.isLive == true) throw seraError(SeraErrorCode.LIVE_IN_PROGRESS)
        val duration = item.duration
        if (duration != null && duration > DEFAULT_MAX_DURATION_SECONDS) {
            throw seraError(
                SeraErrorCode.TOO_LONG,
                message = "This server accepts media up to ${DEFAULT_MAX_DURATION_SECONDS / 60} minutes.",
                detail = "${duration.roundToLong()}s exceeds limit",
            )
        }
        total += plan.filesizeBytes ?: 0L
    }
    if (total > config.maxFilesizeBytes) {
        throw seraError(
            SeraErrorCode.TOO_LARGE,
            detail = "$total bytes across ${matched.size} items",
        )
    }
}

internal fun assertSubtitlesOffered(item: ResolvedItem, subtitles: RemoteSubtitleSpec) {
    val offered = item.subtitles.orEmpty().any { track ->
        track.lang == subtitles.lang && (track.auto == true) == subtitles.auto
    }
    if (!offered) {
        throw seraError(
            SeraErrorCode.MEDIA_UNAVAILABLE,
            message = "Those subtitles are not available any more.",
            detail = "subtitles ${subtitles.lang}${if (subtitles.auto) " (auto)" else ""} not offered",
        )
    }
}

internal fun findDirectFormatCandidate(
    rawRoot: JsonObject?,
    item: ResolvedItem,
    plan: ResolvedPlan? = null,
    fetchPlan: FetchPlan.Ytdlp,
    allowPrivateAddresses: Boolean,
): DirectFormatCandidate? {
    if (rawRoot == null) return null
    if (fetchPlan.merge != null || fetchPlan.remux != null) return null
    val audioSpec = fetchPlan.audio
    if (audioSpec != null && audioSpec.format.lowercase() !in DIRECT_AUDIO_CONTAINERS) return null
    val rawSelector = fetchPlan.selector.trim()
    val selector = if (audioSpec != null) rawSelector.substringBefore('/').trim() else rawSelector
    if (!VALID_SINGLE_FORMAT_ID.matches(selector)) return null

    val entryObj: JsonObject = run {
        val entries = rawRoot["entries"] as? JsonArray
        if (entries != null && entries.isNotEmpty()) {
            val bySourceId = item.sourceId?.let { targetId ->
                entries.firstNotNullOfOrNull { el ->
                    val o = el as? JsonObject ?: return@firstNotNullOfOrNull null
                    if (o["id"].asStr() == targetId) o else null
                }
            }
            bySourceId ?: (entries.getOrNull(item.index) as? JsonObject) ?: return null
        } else {
            rawRoot
        }
    }

    val formatObj: JsonObject? = run {
        val formats = entryObj["formats"] as? JsonArray
        if (formats != null) {
            formats.firstNotNullOfOrNull { el ->
                val o = el as? JsonObject ?: return@firstNotNullOfOrNull null
                if (o["format_id"].asStr() == selector) o else null
            }
        } else if (entryObj["format_id"].asStr() == selector) {
            entryObj
        } else {
            null
        }
    }
    formatObj ?: return null

    val protocol = (formatObj["protocol"].asStr() ?: "https").lowercase()
    if (protocol != "https" && protocol != "http") return null
    val fragments = formatObj["fragments"] as? JsonArray
    if (fragments != null && fragments.isNotEmpty()) return null
    val rawUrl = formatObj["url"].asStr() ?: return null
    val safeUrl = validateProviderUrl(rawUrl, allowPrivateAddresses = allowPrivateAddresses) ?: return null

    val headers = LinkedHashMap<String, String>()
    val rawHeaders = formatObj["http_headers"] as? JsonObject
    if (rawHeaders != null) {
        for ((k, v) in rawHeaders) {
            val lower = k.lowercase()
            if (lower !in SAFE_DIRECT_FORMAT_HEADERS) continue
            val value = (v as? JsonPrimitive)?.contentOrNull?.trim() ?: continue
            if (value.isNotEmpty() && '\r' !in value && '\n' !in value) {
                headers[k] = value
            }
        }
    }
    fetchPlan.headers?.referer?.takeIf { it.isNotBlank() }?.let { headers["Referer"] = it }
    fetchPlan.headers?.origin?.takeIf { it.isNotBlank() }?.let { headers["Origin"] = it }
    fetchPlan.headers?.userAgent?.takeIf { it.isNotBlank() }?.let { headers["User-Agent"] = it }
    val sourceExt = formatObj["ext"].asStr()?.trim()?.lowercase()?.takeIf { it.isNotEmpty() }
    val deferredConversion = audioSpec?.let { spec ->
        ConversionSpec.Audio(
            container = spec.format.lowercase(),
            bitrateKbps = parseAudioBitrateKbps(plan?.audioBitrateKbps, spec.quality),
        )
    }
    return DirectFormatCandidate(
        url = safeUrl,
        headers = headers,
        sourceExt = sourceExt,
        deferredConversion = deferredConversion,
    )
}

internal fun outputFilenameFor(
    task: RemoteTask,
    resolved: ResolvedMedia,
    item: ResolvedItem,
    plan: ResolvedPlan,
    producedFile: File,
    totalFiles: Int,
): String {
    val ext = producedFile.extension.lowercase().ifEmpty { plan.container }
    val suffix = task.trim?.let { trimSuffix(it, item.duration) }.orEmpty()
    if (!task.filename.isNullOrBlank() && totalFiles == 1) {
        return "${sanitizeStem(task.filename)}$suffix.$ext"
    }
    val name = mediaFilename(
        author = resolved.author,
        title = item.title ?: resolved.title,
        container = ext,
        index = if (totalFiles > 1 || resolved.items.size > 1) item.index + 1 else null,
    )
    if (suffix.isEmpty()) return name
    val dot = name.lastIndexOf('.')
    return if (dot > 0) "${name.substring(0, dot)}$suffix${name.substring(dot)}" else "$name$suffix"
}

fun sameHeightFallbackSelector(plan: ResolvedPlan): String? {
    if (plan.kind != "video") return null
    val h = plan.height ?: return null
    val ytdlp = plan.fetch as? FetchPlan.Ytdlp ?: return null
    val selector = ytdlp.selector.trim()
    if (Regex("""\b(?:best|worst)(?:video|audio)?\b""", RegexOption.IGNORE_CASE).containsMatchIn(selector)) {
        return null
    }

    val plus = selector.indexOf('+')
    val rawAudioId = if (plus >= 0) selector.substring(plus + 1).trim() else null
    val audioId = rawAudioId?.takeIf { VALID_AUDIO_ID.matches(it) }

    if (plan.container == "mov") {
        val vCodec = "[vcodec~='^(avc|h264|hev|hvc)']"
        val aCodec = "[acodec~='^(mp4a|aac|ac-3|ec-3)']"
        return if (audioId != null) {
            listOf(
                "bestvideo[height=$h][protocol^=http]$vCodec+$audioId",
                "bestvideo[height=$h][protocol^=http]$vCodec+bestaudio[protocol^=http]$aCodec",
                "best[height=$h][protocol^=http]$vCodec",
                "bestvideo[height=$h]$vCodec+$audioId",
                "bestvideo[height=$h]$vCodec+bestaudio$aCodec",
                "best[height=$h]$vCodec",
            ).joinToString("/")
        } else {
            listOf(
                "best[height=$h][protocol^=http]$vCodec",
                "bestvideo[height=$h][protocol^=http]$vCodec",
                "best[height=$h]$vCodec",
                "bestvideo[height=$h]$vCodec",
            ).joinToString("/")
        }
    }

    if (plan.container == "webm") {
        val vCodec = "[vcodec~='^(vp9|vp09|vp8|av01)']"
        return if (audioId != null) {
            listOf(
                "bestvideo[height=$h][protocol^=http]$vCodec+$audioId",
                "bestvideo[height=$h][protocol^=http]$vCodec+bestaudio[protocol^=http][acodec=opus]",
                "bestvideo[height=$h][protocol^=http]+bestaudio[protocol^=http][acodec=opus]",
                "bestvideo[height=$h][protocol^=http]+bestaudio[protocol^=http]",
                "best[height=$h][protocol^=http]",
                "bestvideo[height=$h]+$audioId",
                "bestvideo[height=$h]+bestaudio",
                "best[height=$h]",
            ).joinToString("/")
        } else {
            listOf(
                "best[height=$h][protocol^=http]$vCodec",
                "best[height=$h][protocol^=http]",
                "bestvideo[height=$h][protocol^=http]$vCodec",
                "bestvideo[height=$h][protocol^=http]",
                "best[height=$h]",
                "bestvideo[height=$h]",
            ).joinToString("/")
        }
    }

    return if (audioId != null) {
        listOf(
            "bestvideo[height=$h][protocol^=http][vcodec^=avc]+$audioId",
            "bestvideo[height=$h][protocol^=http][ext=mp4]+$audioId",
            "bestvideo[height=$h][protocol^=http]+$audioId",
            "bestvideo[height=$h][protocol^=http][vcodec^=avc]+bestaudio[protocol^=http][acodec^=mp4a]",
            "bestvideo[height=$h][protocol^=http][ext=mp4]+bestaudio[protocol^=http][acodec^=mp4a]",
            "bestvideo[height=$h][protocol^=http]+bestaudio[protocol^=http][acodec^=mp4a]",
            "best[height=$h][protocol^=http][ext=mp4]",
            "best[height=$h][protocol^=http]",
            "bestvideo[height=$h]+$audioId",
            "bestvideo[height=$h]+bestaudio[acodec^=mp4a]",
            "bestvideo[height=$h]+bestaudio",
            "best[height=$h]",
        ).joinToString("/")
    } else {
        listOf(
            "best[height=$h][protocol^=http][ext=mp4]",
            "best[height=$h][protocol^=http]",
            "bestvideo[height=$h][protocol^=http][vcodec^=avc]+bestaudio[protocol^=http][acodec^=mp4a]",
            "bestvideo[height=$h][protocol^=http]+bestaudio[protocol^=http][acodec^=mp4a]",
            "bestvideo[height=$h][protocol^=http]",
            "best[height=$h]",
            "bestvideo[height=$h]+bestaudio",
            "bestvideo[height=$h]",
        ).joinToString("/")
    }
}

fun lowerQualityAlternatives(item: ResolvedItem, chosen: ResolvedPlan): List<ResolvedPlan> {
    val ceiling = chosen.height ?: Int.MAX_VALUE
    val chosenKey = planKey(chosen)
    return item.plans
        .filter { plan ->
            plan !== chosen &&
                plan.kind == chosen.kind &&
                planKey(plan) != chosenKey &&
                (plan.height ?: 0) < ceiling
        }
        .sortedByDescending { it.height ?: 0 }
        .take(2)
}

fun sectionIsUsable(
    probed: FfprobeResult?,
    range: RemoteTrimRange,
    itemDuration: Double? = null,
): Boolean {
    if (probed == null || (probed.video == null && probed.audio == null)) return false
    val end = range.end ?: itemDuration
    if (end == null) return probed.durationSeconds == null || probed.durationSeconds > 0.0
    val actual = probed.durationSeconds ?: return false
    val expected = end - range.start
    return abs(actual - expected) <= max(1.0, expected * 0.1)
}

internal suspend fun CoroutineScope.watchDirectoryGrowth(
    directory: File,
    startupGraceMs: Long,
    stallMs: Long,
    onStall: () -> Unit,
) {
    var lastSize = 0L
    var sawBytes = false
    var sinceNs = System.nanoTime()
    val startupGraceNs = TimeUnit.MILLISECONDS.toNanos(startupGraceMs)
    val stallNs = TimeUnit.MILLISECONDS.toNanos(stallMs)
    val pollMs = min(1_000L, max(50L, min(startupGraceMs, stallMs) / 4L))
    while (isActive) {
        delay(pollMs)
        val current = withContext(Dispatchers.IO) {
            directory.listFiles()
                ?.filter { it.isFile }
                ?.sumOf { it.length() }
                ?: 0L
        }
        if (current > 0L) {
            if (!sawBytes || current != lastSize) {
                sawBytes = true
                lastSize = current
                sinceNs = System.nanoTime()
            } else if (System.nanoTime() - sinceNs >= stallNs) {
                onStall()
                return
            }
        } else if (!sawBytes) {
            if (System.nanoTime() - sinceNs >= startupGraceNs) {
                onStall()
                return
            }
        } else {
            if (current != lastSize) {
                lastSize = current
                sinceNs = System.nanoTime()
            } else if (System.nanoTime() - sinceNs >= stallNs) {
                onStall()
                return
            }
        }
    }
}

internal fun findSingleFile(directory: File): File {
    val files = directory.listFiles()
        ?.filter { entry ->
            entry.isFile &&
                !entry.name.endsWith(".part") &&
                !entry.name.endsWith(".tmp") &&
                entry.name != "info.json" &&
                !entry.name.endsWith(".info.json")
        }
        .orEmpty()
    if (files.isEmpty()) {
        throw seraError(
            SeraErrorCode.MEDIA_UNAVAILABLE,
            message = "The download completed without producing a file.",
            detail = "empty scratch dir ${directory.absolutePath}",
        )
    }
    if (files.size == 1) return files[0]
    return files.maxByOrNull { it.length() } ?: files[0]
}

internal fun renameToActualFormat(path: File, claimed: String): File {
    val head = headOf(path)
    if (head.isEmpty()) return path
    val actual = sniffContainer(head)
    if (actual == "exe" && claimed != "exe") {
        throw seraError(
            SeraErrorCode.MEDIA_UNAVAILABLE,
            message = "The source returned an unexpected file type instead of media.",
            detail = "downloaded payload has executable PE header",
        )
    }
    if (actual == null || !contradicts(claimed, actual)) return path
    val base = path.name.substringBeforeLast('.', path.name)
    val corrected = File(path.parentFile, "$base.$actual")
    if (corrected == path) return path
    if (corrected.exists()) corrected.delete()
    if (path.renameTo(corrected)) return corrected
    return try {
        moveFile(path, corrected)
        corrected
    } catch (_: Exception) {
        path
    }
}

internal fun moveFile(source: File, destination: File) {
    destination.parentFile?.mkdirs()
    try {
        Files.move(source.toPath(), destination.toPath(), StandardCopyOption.REPLACE_EXISTING)
    } catch (_: Exception) {
        source.copyTo(destination, overwrite = true)
        source.delete()
    }
}

internal fun targetExtension(spec: ConversionSpec): String =
    when (spec) {
        is ConversionSpec.Audio -> spec.container
        is ConversionSpec.Remux -> spec.container
        is ConversionSpec.Video -> spec.container
        is ConversionSpec.Gif -> "gif"
    }

internal fun stepForPostprocessor(name: String, plan: ResolvedPlan): String =
    when (name) {
        "Merger" -> "Merging video and audio"
        "ExtractAudio" -> "Converting to ${plan.container.uppercase()}"
        "VideoRemuxer" -> "Remuxing to ${plan.container.uppercase()}"
        "MoveFiles" -> "Finishing up"
        else -> "Processing"
    }
