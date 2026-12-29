package dev.sera.node.extractor

import dev.sera.node.model.ConversionSpec
import dev.sera.node.model.FetchPlan
import dev.sera.node.model.NodeRuntimeConfig
import dev.sera.node.model.ProducedFile
import dev.sera.node.model.ProviderHotConfig
import dev.sera.node.model.RemoteSubtitleSpec
import dev.sera.node.model.RemoteTrimRange
import dev.sera.node.model.ResolvedItem
import dev.sera.node.model.ResolvedMedia
import dev.sera.node.model.ResolvedPlan
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import java.io.File
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import kotlin.math.min

private const val DOWNLOAD_SHARE = 0.85
private const val SECTION_STARTUP_GRACE_MS = 45_000L
private const val SECTION_STALL_MS = 20_000L
private val VALIDATED_AUDIO_VIDEO_EXTS = setOf(
    "mp4",
    "webm",
    "mov",
    "mkv",
    "mp3",
    "m4a",
    "opus",
    "wav",
    "flac",
    "ogg",
)
private val FORMAT_FALLBACK_ANSWERS = setOf(
    FailureClass.FORMAT_UNAVAILABLE,
    FailureClass.STREAM_403,
    FailureClass.CDN_DOWNLOAD_FAILURE,
    FailureClass.SOURCE_ERROR,
)

internal sealed interface ItemExecutionResult {
    data class Subtitles(
        val index: Int,
        val file: File,
        val item: ResolvedItem,
        val plan: ResolvedPlan,
    ) : ItemExecutionResult

    data class Media(
        val index: Int,
        val file: File,
        val usedPlan: ResolvedPlan,
        val item: ResolvedItem,
        val requestedPlan: ResolvedPlan,
        val subtitleFile: File? = null,
        val probedValid: Boolean = false,
    ) : ItemExecutionResult
}

internal class TaskMediaProcessor(
    private val executor: MediaCommandExecutor,
    private val httpFetcher: HttpFetcher,
    private val ffmpegProcessor: FfmpegMediaProcessor,
) {

    private data class FetchedMediaFile(
        val file: File,
        val plan: ResolvedPlan,
        val verifiedByFfmpeg: Boolean,
        val deferredConversion: ConversionSpec? = null,
    )

    private data class FetchedOneResult(
        val file: File,
        val verifiedByFfmpeg: Boolean,
        val deferredConversion: ConversionSpec? = null,
    )

    suspend fun processSingleItem(
        index: Int,
        item: ResolvedItem,
        plan: ResolvedPlan,
        resolved: ResolvedMedia,
        sharedInfoJsonPath: File?,
        rawInfoJsonRoot: JsonObject?,
        trim: RemoteTrimRange?,
        subtitles: RemoteSubtitleSpec?,
        config: NodeRuntimeConfig,
        hotConfig: ProviderHotConfig?,
        scratchDir: File,
        isCancelled: () -> Boolean,
        onFraction: suspend (Double, String, Long?, Long?, Double?, Double?) -> Unit,
    ): ItemExecutionResult {
        if (isCancelled()) throw seraError(SeraErrorCode.CANCELLED)
        if (subtitles != null) assertSubtitlesOffered(item, subtitles)

        if (subtitles?.only == true) {
            onFraction(0.0, "Downloading subtitles", null, null, null, null)
            val subFile = fetchSubtitles(
                resolved = resolved,
                item = item,
                plan = plan,
                scratchDir = scratchDir,
                index = index,
                sharedInfoJsonPath = sharedInfoJsonPath,
                subtitles = subtitles,
                config = config,
                hotConfig = hotConfig,
                isCancelled = isCancelled,
            )
            onFraction(1.0, "Downloading subtitles", null, null, null, null)
            return ItemExecutionResult.Subtitles(index = index, file = subFile, item = item, plan = plan)
        }

        return coroutineScope {
            val expectedExt = (plan.convert?.let { targetExtension(it) } ?: plan.container).lowercase()
            val coverDeferred = if (plan.kind == "audio" && expectedExt in TAGGABLE_AUDIO) {
                async {
                    prepareCoverArt(
                        resolved = resolved,
                        item = item,
                        scratchDir = scratchDir,
                        index = index,
                        config = config,
                        isCancelled = isCancelled,
                    )
                }
            } else {
                null
            }

            try {
                val (downloaded, usedPlan, trimmedByFfmpeg, deferredConversion) = fetchWithFallback(
                    scratchDir = scratchDir,
                    resolved = resolved,
                    item = item,
                    requestedPlan = plan,
                    index = index,
                    sharedInfoJsonPath = sharedInfoJsonPath,
                    rawInfoJsonRoot = rawInfoJsonRoot,
                    trim = trim,
                    embedSubtitles = subtitles?.takeIf { it.format == "embed" },
                    config = config,
                    hotConfig = hotConfig,
                    isCancelled = isCancelled,
                    onFraction = onFraction,
                )

                var verifiedByFfmpeg = trimmedByFfmpeg
                var alreadyTagged = false
                val effectiveConvert = usedPlan.convert ?: deferredConversion

                val converted = if (effectiveConvert != null) {
                    val canCombineAudioTag = usedPlan.kind == "audio" &&
                        effectiveConvert is ConversionSpec.Audio &&
                        effectiveConvert.container.lowercase() in TAGGABLE_AUDIO
                    val combinedTags = if (canCombineAudioTag) {
                        MediaAudioTags(
                            title = item.tags?.track ?: item.title ?: resolved.title,
                            artist = item.tags?.artist ?: resolved.author,
                            album = item.tags?.album,
                        )
                    } else {
                        null
                    }
                    val combinedCover = if (canCombineAudioTag) coverDeferred?.await() else null
                    val out = try {
                        convertOne(
                            input = downloaded,
                            spec = effectiveConvert,
                            scratchDir = scratchDir,
                            index = index,
                            durationSeconds = item.duration,
                            config = config,
                            tags = combinedTags,
                            coverPath = combinedCover,
                            isCancelled = isCancelled,
                            onFraction = onFraction,
                        )
                    } finally {
                        if (canCombineAudioTag) {
                            withContext(NonCancellable + Dispatchers.IO) {
                                File(scratchDir, "cover-$index").deleteRecursively()
                            }
                        }
                    }
                    if (out != downloaded) {
                        withContext(Dispatchers.IO) { downloaded.delete() }
                        verifiedByFfmpeg = true
                    }
                    if (canCombineAudioTag) alreadyTagged = true
                    out
                } else {
                    downloaded
                }

                val finished = if (usedPlan.kind == "audio" && !alreadyTagged) {
                    val preparedCover = coverDeferred?.await()
                    val tagged = tagOne(
                        input = converted,
                        resolved = resolved,
                        item = item,
                        scratchDir = scratchDir,
                        index = index,
                        config = config,
                        preparedCover = preparedCover,
                        coverAlreadyPrepared = coverDeferred != null,
                        isCancelled = isCancelled,
                    )
                    if (tagged != converted) {
                        withContext(Dispatchers.IO) { converted.delete() }
                        verifiedByFfmpeg = true
                    }
                    tagged
                } else {
                    if (!alreadyTagged) coverDeferred?.cancel()
                    converted
                }

                var subtitleFile: File? = null
                if (subtitles != null && subtitles.format != "embed") {
                    onFraction(0.99, "Downloading subtitles", null, null, null, null)
                    subtitleFile = fetchSubtitles(
                        resolved = resolved,
                        item = item,
                        plan = usedPlan,
                        scratchDir = scratchDir,
                        index = index,
                        sharedInfoJsonPath = sharedInfoJsonPath,
                        subtitles = subtitles,
                        config = config,
                        hotConfig = hotConfig,
                        isCancelled = isCancelled,
                    )
                }

                onFraction(1.0, "Finalizing", null, null, null, null)
                ItemExecutionResult.Media(
                    index = index,
                    file = finished,
                    usedPlan = usedPlan,
                    item = item,
                    requestedPlan = plan,
                    subtitleFile = subtitleFile,
                    probedValid = verifiedByFfmpeg,
                )
            } catch (error: Throwable) {
                coverDeferred?.cancel()
                throw error
            }
        }
    }

    suspend fun validateProduced(
        produced: List<ProducedFile>,
        maxFilesizeBytes: Long,
        verifiedPaths: Set<String>,
        isCancelled: () -> Boolean,
    ) {
        var totalBytes = 0L
        val toProbe = ArrayList<ProducedFile>()
        for (fileInfo in produced) {
            val file = File(fileInfo.filePath)
            val (exists, size) = withContext(Dispatchers.IO) {
                file.exists() to file.length()
            }
            if (!exists || size == 0L) {
                throw seraError(
                    SeraErrorCode.CONVERSION_FAILED,
                    message = "The download finished but produced an empty file.",
                    detail = "empty output: ${fileInfo.name}",
                )
            }
            if (size > maxFilesizeBytes) {
                throw seraError(
                    SeraErrorCode.TOO_LARGE,
                    message = "The converted file is larger than this server allows.",
                    detail = "$size bytes: ${fileInfo.name}",
                )
            }
            totalBytes += size
            if (totalBytes > maxFilesizeBytes) {
                throw seraError(
                    SeraErrorCode.TOO_LARGE,
                    message = "The output exceeds the maximum allowed size.",
                    hint = "Try a lower quality or fewer items.",
                    detail = "$totalBytes total bytes across ${produced.size} items",
                )
            }

            val ext = fileInfo.name.substringAfterLast('.', "").lowercase()
            if (ext != "srt" && ext != "vtt") {
                val head = withContext(Dispatchers.IO) { headOf(file) }
                val imposter = sniffTextImposter(head)
                if (imposter != null) {
                    throw seraError(
                        SeraErrorCode.MEDIA_UNAVAILABLE,
                        message = "The source returned a page instead of the media.",
                        hint = "The post may have become private, or the site may be asking for a login.",
                        detail = "${fileInfo.name} is $imposter, not media",
                    )
                }
                if (isExecutableHeader(head)) {
                    throw seraError(
                        SeraErrorCode.MEDIA_UNAVAILABLE,
                        message = "The source returned an unexpected file type instead of media.",
                        detail = "${fileInfo.name} has an executable header",
                    )
                }
            }
            if (ext in VALIDATED_AUDIO_VIDEO_EXTS && fileInfo.filePath !in verifiedPaths) {
                toProbe.add(fileInfo)
            }
        }

        if (toProbe.isNotEmpty()) {
            coroutineScope {
                val probeSemaphore = Semaphore(3)
                toProbe.map { fileInfo ->
                    async {
                        probeSemaphore.withPermit {
                            val file = File(fileInfo.filePath)
                            val probed = runCatchingCancellable {
                                executor.probeMedia(file, timeoutMs = 30_000L, isCancelled = isCancelled)
                            }.getOrNull()
                            if (isCancelled()) throw seraError(SeraErrorCode.CANCELLED)
                            if (probed?.durationSeconds != null && probed.durationSeconds <= 0.0) {
                                throw seraError(
                                    SeraErrorCode.CONVERSION_FAILED,
                                    message = "The download finished but the file has no playable content.",
                                    detail = "zero duration: ${fileInfo.name}",
                                )
                            }
                            if (probed == null || (probed.video == null && probed.audio == null)) {
                                throw seraError(
                                    SeraErrorCode.CONVERSION_FAILED,
                                    message = "The download finished but the file could not be verified.",
                                    detail = "unreadable output: ${fileInfo.name}",
                                )
                            }
                        }
                    }
                }.awaitAll()
            }
        }
    }

    private suspend fun fetchWithFallback(
        scratchDir: File,
        resolved: ResolvedMedia,
        item: ResolvedItem,
        requestedPlan: ResolvedPlan,
        index: Int,
        sharedInfoJsonPath: File?,
        rawInfoJsonRoot: JsonObject?,
        trim: RemoteTrimRange?,
        embedSubtitles: RemoteSubtitleSpec?,
        config: NodeRuntimeConfig,
        hotConfig: ProviderHotConfig?,
        isCancelled: () -> Boolean,
        onFraction: suspend (Double, String, Long?, Long?, Double?, Double?) -> Unit,
    ): FetchedMediaFile {
        val candidates = listOf(requestedPlan) + lowerQualityAlternatives(item, requestedPlan)
        for (attempt in candidates.indices) {
            val candidate = candidates[attempt]
            try {
                val fetched = fetchOne(
                    scratchDir = scratchDir,
                    resolved = resolved,
                    item = item,
                    plan = candidate,
                    index = index,
                    sharedInfoJsonPath = sharedInfoJsonPath,
                    rawInfoJsonRoot = rawInfoJsonRoot,
                    trim = trim,
                    embedSubtitles = embedSubtitles,
                    config = config,
                    hotConfig = hotConfig,
                    isCancelled = isCancelled,
                    onFraction = onFraction,
                )
                return FetchedMediaFile(
                    file = fetched.file,
                    plan = candidate,
                    verifiedByFfmpeg = fetched.verifiedByFfmpeg,
                    deferredConversion = fetched.deferredConversion,
                )
            } catch (error: Throwable) {
                if (error is CancellationException) throw error
                val failure = classifyFailure(error)
                val hasNext = attempt + 1 < candidates.size
                if (!hasNext || failure !in FORMAT_FALLBACK_ANSWERS) throw error
            }
        }
        throw seraError(SeraErrorCode.MEDIA_UNAVAILABLE, detail = "no format could be fetched")
    }

    private suspend fun fetchOne(
        scratchDir: File,
        resolved: ResolvedMedia,
        item: ResolvedItem,
        plan: ResolvedPlan,
        index: Int,
        sharedInfoJsonPath: File?,
        rawInfoJsonRoot: JsonObject?,
        trim: RemoteTrimRange?,
        embedSubtitles: RemoteSubtitleSpec?,
        config: NodeRuntimeConfig,
        hotConfig: ProviderHotConfig?,
        isCancelled: () -> Boolean,
        onFraction: suspend (Double, String, Long?, Long?, Double?, Double?) -> Unit,
    ): FetchedOneResult {
        val itemScratch = File(scratchDir, "sel-$index")
        withContext(Dispatchers.IO) { itemScratch.mkdirs() }

        val step = if (resolved.items.size > 1) "Downloading ${index + 1}" else "Downloading"
        onFraction(0.0, step, null, null, null, null)

        val timeoutMs = config.jobTimeoutSeconds.toLong() * 1000L

        if (plan.fetch is FetchPlan.Direct) {
            val (path, verified) = fetchDirectPlan(
                itemScratch = itemScratch,
                resolved = resolved,
                plan = plan,
                direct = plan.fetch,
                step = step,
                trim = trim,
                embedSubtitles = embedSubtitles,
                config = config,
                hotConfig = hotConfig,
                timeoutMs = timeoutMs,
                isCancelled = isCancelled,
                onFraction = onFraction,
            )
            return FetchedOneResult(file = path, verifiedByFfmpeg = verified)
        }

        val fetchPlan = plan.fetch as FetchPlan.Ytdlp

        if (trim == null && embedSubtitles == null) {
            val fastDirect = tryDirectFormatDownload(
                itemScratch = itemScratch,
                item = item,
                plan = plan,
                fetchPlan = fetchPlan,
                rawInfoJsonRoot = rawInfoJsonRoot,
                step = step,
                config = config,
                timeoutMs = timeoutMs,
                isCancelled = isCancelled,
                onFraction = onFraction,
            )
            if (fastDirect != null) {
                return fastDirect
            }
        }

        val (path, verified) = fetchYtdlpPlan(
            itemScratch = itemScratch,
            resolved = resolved,
            item = item,
            plan = plan,
            fetchPlan = fetchPlan,
            loadInfoJsonPath = sharedInfoJsonPath,
            step = step,
            trim = trim,
            embedSubtitles = embedSubtitles,
            config = config,
            hotConfig = hotConfig,
            timeoutMs = timeoutMs,
            isCancelled = isCancelled,
            onFraction = onFraction,
        )
        return FetchedOneResult(file = path, verifiedByFfmpeg = verified)
    }

    private suspend fun fetchDirectPlan(
        itemScratch: File,
        resolved: ResolvedMedia,
        plan: ResolvedPlan,
        direct: FetchPlan.Direct,
        step: String,
        trim: RemoteTrimRange?,
        embedSubtitles: RemoteSubtitleSpec?,
        config: NodeRuntimeConfig,
        hotConfig: ProviderHotConfig?,
        timeoutMs: Long,
        isCancelled: () -> Boolean,
        onFraction: suspend (Double, String, Long?, Long?, Double?, Double?) -> Unit,
    ): Pair<File, Boolean> {
        if (embedSubtitles != null) {
            throw seraError(
                SeraErrorCode.MEDIA_UNAVAILABLE,
                message = "Subtitles cannot be embedded in this file.",
                detail = "embed requested on a direct download",
            )
        }
        val destination = File(itemScratch, "media.${plan.container}")
        val resultRef = AtomicReference<DirectDownloadProgress?>(null)
        coroutineScope {
            val pumpJob = launch {
                while (isActive) {
                    delay(500L)
                    val p = resultRef.get() ?: continue
                    val frac = if (p.bytesTotal != null && p.bytesTotal > 0L) {
                        (p.bytesDownloaded.toDouble() / p.bytesTotal.toDouble()).coerceIn(0.0, 1.0) * DOWNLOAD_SHARE
                    } else {
                        0.0
                    }
                    onFraction(frac, step, p.bytesDownloaded, p.bytesTotal, p.speedBytesPerSecond, p.etaSeconds)
                }
            }
            val allowedHosts = if (resolved.provider == "instagram") {
                hotConfig?.instagram?.cdnHosts?.takeIf { it.isNotEmpty() } ?: DEFAULT_INSTAGRAM_CDN_HOSTS
            } else {
                null
            }
            val directHeaders = buildMap<String, String> {
                direct.headers?.referer?.takeIf { it.isNotBlank() }?.let { put("Referer", it) }
                direct.headers?.origin?.takeIf { it.isNotBlank() }?.let { put("Origin", it) }
                direct.headers?.userAgent?.takeIf { it.isNotBlank() }?.let { put("User-Agent", it) }
            }
            try {
                if (directHeaders.isEmpty()) {
                    httpFetcher.downloadDirect(
                        url = direct.url,
                        destination = destination,
                        maxBytes = config.maxFilesizeBytes,
                        timeoutMs = timeoutMs,
                        allowPrivateAddresses = config.allowPrivateAddresses,
                        allowUrl = { candidate ->
                            allowedHosts == null || hostMatchesAny(candidate.host, allowedHosts)
                        },
                        isCancelled = isCancelled,
                        onProgress = { progress -> resultRef.set(progress) },
                    )
                } else {
                    httpFetcher.downloadDirectWithHeaders(
                        url = direct.url,
                        destination = destination,
                        maxBytes = config.maxFilesizeBytes,
                        timeoutMs = timeoutMs,
                        headers = directHeaders,
                        allowPrivateAddresses = config.allowPrivateAddresses,
                        allowUrl = { candidate ->
                            allowedHosts == null || hostMatchesAny(candidate.host, allowedHosts)
                        },
                        isCancelled = isCancelled,
                        onProgress = { progress -> resultRef.set(progress) },
                    )
                }
            } finally {
                pumpJob.cancel()
            }
        }
        resultRef.get()?.let { p ->
            val frac = if (p.bytesTotal != null && p.bytesTotal > 0L) {
                (p.bytesDownloaded.toDouble() / p.bytesTotal.toDouble()).coerceIn(0.0, 1.0) * DOWNLOAD_SHARE
            } else {
                DOWNLOAD_SHARE
            }
            onFraction(frac, step, p.bytesDownloaded, p.bytesTotal, p.speedBytesPerSecond, p.etaSeconds)
        }
        val fetched = withContext(Dispatchers.IO) { renameToActualFormat(destination, plan.container) }
        if (trim == null) return fetched to false

        onFraction(DOWNLOAD_SHARE, "Trimming", null, null, null, null)
        val ext = fetched.extension.ifEmpty { plan.container }
        val trimmed = File(itemScratch, "trimmed.$ext")
        ffmpegProcessor.trimMedia(
            input = fetched,
            output = trimmed,
            range = trim,
            maxOutputBytes = config.maxFilesizeBytes,
            timeoutMs = timeoutMs,
            isCancelled = isCancelled,
        )
        withContext(Dispatchers.IO) { fetched.delete() }
        return trimmed to true
    }

    private suspend fun tryDirectFormatDownload(
        itemScratch: File,
        item: ResolvedItem,
        plan: ResolvedPlan,
        fetchPlan: FetchPlan.Ytdlp,
        rawInfoJsonRoot: JsonObject?,
        step: String,
        config: NodeRuntimeConfig,
        timeoutMs: Long,
        isCancelled: () -> Boolean,
        onFraction: suspend (Double, String, Long?, Long?, Double?, Double?) -> Unit,
    ): FetchedOneResult? {
        val directCandidate = findDirectFormatCandidate(
            rawRoot = rawInfoJsonRoot,
            item = item,
            plan = plan,
            fetchPlan = fetchPlan,
            allowPrivateAddresses = config.allowPrivateAddresses,
        ) ?: return null
        val targetExt = directCandidate.sourceExt ?: plan.container
        val directDest = File(itemScratch, "media.$targetExt")
        return try {
            val resultRef = AtomicReference<DirectDownloadProgress?>(null)
            coroutineScope {
                val pumpJob = launch {
                    while (isActive) {
                        delay(500L)
                        val p = resultRef.get() ?: continue
                        val frac = if (p.bytesTotal != null && p.bytesTotal > 0L) {
                            (p.bytesDownloaded.toDouble() / p.bytesTotal.toDouble()).coerceIn(0.0, 1.0) * DOWNLOAD_SHARE
                        } else {
                            0.0
                        }
                        onFraction(frac, step, p.bytesDownloaded, p.bytesTotal, p.speedBytesPerSecond, p.etaSeconds)
                    }
                }
                try {
                    httpFetcher.downloadDirectWithHeaders(
                        url = directCandidate.url,
                        destination = directDest,
                        maxBytes = config.maxFilesizeBytes,
                        timeoutMs = timeoutMs,
                        headers = directCandidate.headers,
                        allowPrivateAddresses = config.allowPrivateAddresses,
                        isCancelled = isCancelled,
                        onProgress = { progress -> resultRef.set(progress) },
                    )
                } finally {
                    pumpJob.cancel()
                }
            }
            resultRef.get()?.let { p ->
                val frac = if (p.bytesTotal != null && p.bytesTotal > 0L) {
                    (p.bytesDownloaded.toDouble() / p.bytesTotal.toDouble()).coerceIn(0.0, 1.0) * DOWNLOAD_SHARE
                } else {
                    DOWNLOAD_SHARE
                }
                onFraction(frac, step, p.bytesDownloaded, p.bytesTotal, p.speedBytesPerSecond, p.etaSeconds)
            }
            val head = withContext(Dispatchers.IO) { headOf(directDest) }
            if (directDest.length() > 0L && sniffTextImposter(head) == null && !isExecutableHeader(head)) {
                val renamed = withContext(Dispatchers.IO) { renameToActualFormat(directDest, targetExt) }
                FetchedOneResult(
                    file = renamed,
                    verifiedByFfmpeg = false,
                    deferredConversion = directCandidate.deferredConversion,
                )
            } else {
                withContext(Dispatchers.IO) { directDest.delete() }
                null
            }
        } catch (cancelled: CancellationException) {
            withContext(NonCancellable + Dispatchers.IO) { directDest.delete() }
            throw cancelled
        } catch (error: Throwable) {
            withContext(NonCancellable + Dispatchers.IO) { directDest.delete() }
            if (isCancelled() || (error is SeraException && error.code == SeraErrorCode.CANCELLED)) {
                throw error
            }
            null
        }
    }

    private suspend fun fetchYtdlpPlan(
        itemScratch: File,
        resolved: ResolvedMedia,
        item: ResolvedItem,
        plan: ResolvedPlan,
        fetchPlan: FetchPlan.Ytdlp,
        loadInfoJsonPath: File?,
        step: String,
        trim: RemoteTrimRange?,
        embedSubtitles: RemoteSubtitleSpec?,
        config: NodeRuntimeConfig,
        hotConfig: ProviderHotConfig?,
        timeoutMs: Long,
        isCancelled: () -> Boolean,
        onFraction: suspend (Double, String, Long?, Long?, Double?, Double?) -> Unit,
    ): Pair<File, Boolean> {
        val target = fetchPlan.target ?: resolved.url
        val youtubeExtra = if (resolved.provider == "youtube") hotConfig?.youtube?.extraArgs.orEmpty() else emptyList()
        val youtubeRemoteComponents = if (resolved.provider == "youtube") {
            hotConfig?.youtube?.remoteComponents.orEmpty().map { it.trim() }.filter { it.isNotEmpty() }
        } else {
            emptyList()
        }
        val baseExtractorArgs = fetchPlan.extractorArgs.orEmpty()
        val localPotArg = if (resolved.provider == "youtube") {
            YoutubeExtractor.potExtractorArg(config, hotConfig)
        } else {
            null
        }
        val effectiveExtractorArgs = if (localPotArg != null && localPotArg !in baseExtractorArgs) {
            baseExtractorArgs + localPotArg
        } else {
            baseExtractorArgs
        }

        suspend fun runDownload(
            infoPath: File?,
            sections: YtdlpSectionSpec?,
            downloadCancelled: () -> Boolean,
            formatSelector: String,
        ) {
            withContext(Dispatchers.IO) {
                itemScratch.deleteRecursively()
                itemScratch.mkdirs()
            }
            val sawPostprocessorRef = AtomicReference<String?>(null)
            val latestProgressRef = AtomicReference<YtdlpProgress?>(null)
            val latestStepRef = AtomicReference(step)

            coroutineScope {
                val pumpJob = launch {
                    while (isActive) {
                        delay(500L)
                        val p = latestProgressRef.get() ?: continue
                        val frac = (p.percent / 100.0) * DOWNLOAD_SHARE
                        onFraction(
                            frac,
                            latestStepRef.get(),
                            p.bytesDownloaded,
                            p.bytesTotal,
                            p.speedBytesPerSecond,
                            p.etaSeconds,
                        )
                    }
                }
                try {
                    executor.download(
                        YtdlpDownloadOptions(
                            url = target,
                            format = formatSelector,
                            workdir = itemScratch,
                            outputTemplate = "media.%(ext)s",
                            timeoutMs = timeoutMs,
                            maxFilesizeBytes = config.maxFilesizeBytes,
                            extractorArgs = effectiveExtractorArgs,
                            extraArgs = youtubeExtra,
                            remoteComponents = youtubeRemoteComponents,
                            useExtractors = fetchPlan.useExtractors,
                            headers = fetchPlan.headers,
                            mergeContainer = fetchPlan.merge,
                            remuxContainer = fetchPlan.remux,
                            audioFormat = fetchPlan.audio?.format,
                            audioQuality = fetchPlan.audio?.quality,
                            playlistItem = resolvePlaylistItem(resolved, item, fetchPlan),
                            expectedTotalBytes = plan.filesizeBytes,
                            subtitles = embedSubtitles?.let { YtdlpSubtitleFilter(it.lang, it.auto) },
                            sections = sections,
                            loadInfoJsonPath = infoPath,
                            allowPrivateAddresses = config.allowPrivateAddresses,
                            isMeteredNetwork = config.isMeteredNetwork,
                            isCancelled = downloadCancelled,
                            onProgress = { progress ->
                                if (progress.postprocessor != null && progress.postprocessor != sawPostprocessorRef.get()) {
                                    sawPostprocessorRef.set(progress.postprocessor)
                                    latestStepRef.set(stepForPostprocessor(progress.postprocessor, plan))
                                }
                                latestProgressRef.set(progress)
                            },
                        ),
                    )
                } finally {
                    pumpJob.cancel()
                }
            }
            latestProgressRef.get()?.let { p ->
                val frac = (p.percent / 100.0) * DOWNLOAD_SHARE
                onFraction(
                    frac,
                    latestStepRef.get(),
                    p.bytesDownloaded,
                    p.bytesTotal,
                    p.speedBytesPerSecond,
                    p.etaSeconds,
                )
            }
        }

        suspend fun attemptFormat(
            formatSelector: String,
            sections: YtdlpSectionSpec?,
            downloadCancelled: () -> Boolean,
        ) {
            if (loadInfoJsonPath != null) {
                try {
                    runDownload(loadInfoJsonPath, sections, downloadCancelled, formatSelector)
                    return
                } catch (error: Throwable) {
                    if (error is CancellationException) throw error
                    if (downloadCancelled() || isCancelled()) throw error
                    val failure = classifyFailure(error)
                    if (
                        failure == FailureClass.STREAM_403 ||
                        failure == FailureClass.CDN_DOWNLOAD_FAILURE ||
                        failure == FailureClass.FORMAT_UNAVAILABLE ||
                        failure == FailureClass.NETWORK_ERROR
                    ) {
                        runDownload(null, sections, downloadCancelled, formatSelector)
                        return
                    }
                    throw error
                }
            }
            runDownload(null, sections, downloadCancelled, formatSelector)
        }

        val sameHeightFallback = sameHeightFallbackSelector(plan)

        suspend fun downloadWithSameHeight(
            sections: YtdlpSectionSpec? = null,
            downloadCancelled: () -> Boolean = isCancelled,
        ) {
            try {
                attemptFormat(fetchPlan.selector, sections, downloadCancelled)
            } catch (error: Throwable) {
                if (error is CancellationException) throw error
                if (downloadCancelled() || isCancelled() || sameHeightFallback == null) throw error
                val failure = classifyFailure(error)
                if (failure !in FORMAT_FALLBACK_ANSWERS) throw error
                attemptFormat(sameHeightFallback, sections, downloadCancelled)
            }
        }

        if (trim == null) {
            downloadWithSameHeight()
            return withContext(Dispatchers.IO) { findSingleFile(itemScratch) } to false
        }

        val stalled = AtomicBoolean(false)
        val combinedCancelled = { isCancelled() || stalled.get() }
        val sectionOk = coroutineScope {
            val watcher = launch {
                watchDirectoryGrowth(
                    directory = itemScratch,
                    startupGraceMs = SECTION_STARTUP_GRACE_MS,
                    stallMs = SECTION_STALL_MS,
                ) { stalled.set(true) }
            }
            try {
                downloadWithSameHeight(
                    sections = YtdlpSectionSpec(
                        start = trim.start,
                        end = trim.end,
                        forceKeyframes = trim.start > 0.0,
                    ),
                    downloadCancelled = combinedCancelled,
                )
                watcher.cancel()
                val cut = withContext(Dispatchers.IO) { findSingleFile(itemScratch) }
                val probed = runCatchingCancellable {
                    executor.probeMedia(cut, timeoutMs = 30_000L, isCancelled = isCancelled)
                }.getOrNull()
                if (sectionIsUsable(probed, trim, item.duration)) cut else null
            } catch (error: Throwable) {
                watcher.cancel()
                if (error is CancellationException) throw error
                if (isCancelled()) throw error
                null
            }
        }

        if (sectionOk != null) return sectionOk to true

        downloadWithSameHeight()
        val full = withContext(Dispatchers.IO) { findSingleFile(itemScratch) }
        onFraction(DOWNLOAD_SHARE, "Trimming", null, null, null, null)
        val ext = full.extension.ifEmpty { plan.container }
        val trimmed = File(itemScratch, "trimmed.$ext")
        ffmpegProcessor.trimMedia(
            input = full,
            output = trimmed,
            range = trim,
            maxOutputBytes = config.maxFilesizeBytes,
            timeoutMs = timeoutMs,
            isCancelled = isCancelled,
        )
        withContext(Dispatchers.IO) { full.delete() }
        return trimmed to true
    }

    private suspend fun convertOne(
        input: File,
        spec: ConversionSpec,
        scratchDir: File,
        index: Int,
        durationSeconds: Double?,
        config: NodeRuntimeConfig,
        tags: MediaAudioTags? = null,
        coverPath: File? = null,
        isCancelled: () -> Boolean,
        onFraction: suspend (Double, String, Long?, Long?, Double?, Double?) -> Unit,
    ): File {
        val target = targetExtension(spec)
        val itemDir = File(scratchDir, "sel-$index")
        val output = File(itemDir, "converted.$target")
        val step = "Converting to ${target.uppercase()}"
        onFraction(DOWNLOAD_SHARE, step, null, null, null, null)

        val lastPctRef = AtomicReference(0.0)
        coroutineScope {
            val pumpJob = launch {
                while (isActive) {
                    delay(500L)
                    val pct = lastPctRef.get()
                    if (pct > 0.0) {
                        onFraction(
                            DOWNLOAD_SHARE + (pct / 100.0) * (1.0 - DOWNLOAD_SHARE),
                            step,
                            null,
                            null,
                            null,
                            null,
                        )
                    }
                }
            }
            try {
                ffmpegProcessor.convert(
                    input = input,
                    output = output,
                    spec = spec,
                    durationSeconds = durationSeconds,
                    maxOutputBytes = config.maxFilesizeBytes,
                    timeoutMs = config.jobTimeoutSeconds.toLong() * 1000L,
                    tags = tags,
                    coverPath = coverPath,
                    scratchDir = if (tags != null || coverPath != null) itemDir else null,
                    isCancelled = isCancelled,
                    onProgress = { pct -> lastPctRef.set(pct) },
                )
            } finally {
                pumpJob.cancel()
            }
        }
        val finalPct = lastPctRef.get()
        if (finalPct > 0.0) {
            onFraction(DOWNLOAD_SHARE + (finalPct / 100.0) * (1.0 - DOWNLOAD_SHARE), step, null, null, null, null)
        }
        return output
    }

    private suspend fun prepareCoverArt(
        resolved: ResolvedMedia,
        item: ResolvedItem,
        scratchDir: File,
        index: Int,
        config: NodeRuntimeConfig,
        isCancelled: () -> Boolean,
    ): File? {
        val candidates = listOfNotNull(item.thumbnailUrl, item.thumbnailFallbackUrl, resolved.thumbnailUrl).distinct()
        if (candidates.isEmpty()) return null
        val coverDir = File(scratchDir, "cover-$index")
        withContext(Dispatchers.IO) { coverDir.mkdirs() }
        for ((attempt, thumbnail) in candidates.withIndex()) {
            val source = File(coverDir, "thumbnail-$attempt.img")
            val cover = File(coverDir, "cover.jpg")
            try {
                httpFetcher.downloadDirect(
                    url = thumbnail,
                    destination = source,
                    maxBytes = 10L * 1024L * 1024L,
                    timeoutMs = 30_000L,
                    allowPrivateAddresses = config.allowPrivateAddresses,
                    isCancelled = isCancelled,
                )
                ffmpegProcessor.squareCover(source, cover, isCancelled = isCancelled)
                return cover
            } catch (error: Throwable) {
                if (error is CancellationException) throw error
                withContext(Dispatchers.IO) { cover.delete() }
            } finally {
                withContext(NonCancellable + Dispatchers.IO) { source.delete() }
            }
        }
        return null
    }

    private suspend fun tagOne(
        input: File,
        resolved: ResolvedMedia,
        item: ResolvedItem,
        scratchDir: File,
        index: Int,
        config: NodeRuntimeConfig,
        preparedCover: File? = null,
        coverAlreadyPrepared: Boolean = false,
        isCancelled: () -> Boolean,
    ): File {
        val ext = input.extension.lowercase()
        if (ext !in TAGGABLE_AUDIO) return input

        val dir = File(scratchDir, "sel-$index")
        val artist = item.tags?.artist ?: resolved.author
        val title = item.tags?.track ?: item.title ?: resolved.title
        val coverPath = if (coverAlreadyPrepared) {
            preparedCover
        } else {
            prepareCoverArt(
                resolved = resolved,
                item = item,
                scratchDir = scratchDir,
                index = index,
                config = config,
                isCancelled = isCancelled,
            )
        }

        val output = File(dir, "tagged.$ext")
        return try {
            ffmpegProcessor.tagAudio(
                input = input,
                output = output,
                tags = MediaAudioTags(title = title, artist = artist, album = item.tags?.album),
                coverPath = coverPath,
                scratchDir = dir,
                timeoutMs = config.jobTimeoutSeconds.toLong() * 1000L,
                isCancelled = isCancelled,
            )
            output
        } catch (error: Throwable) {
            if (error is CancellationException) throw error
            input
        } finally {
            withContext(NonCancellable + Dispatchers.IO) {
                File(scratchDir, "cover-$index").deleteRecursively()
            }
        }
    }

    private suspend fun fetchSubtitles(
        resolved: ResolvedMedia,
        item: ResolvedItem,
        plan: ResolvedPlan,
        scratchDir: File,
        index: Int,
        sharedInfoJsonPath: File?,
        subtitles: RemoteSubtitleSpec,
        config: NodeRuntimeConfig,
        hotConfig: ProviderHotConfig?,
        isCancelled: () -> Boolean,
    ): File {
        val subDir = File(scratchDir, "subs-$index")
        withContext(Dispatchers.IO) { subDir.mkdirs() }
        val fetchPlan = plan.fetch as? FetchPlan.Ytdlp
            ?: item.plans.firstNotNullOfOrNull { it.fetch as? FetchPlan.Ytdlp }
        val targetUrl = fetchPlan?.target ?: resolved.url
        val youtubeExtra = if (resolved.provider == "youtube") hotConfig?.youtube?.extraArgs.orEmpty() else emptyList()
        val youtubeRemoteComponents = if (resolved.provider == "youtube") {
            hotConfig?.youtube?.remoteComponents.orEmpty().map { it.trim() }.filter { it.isNotEmpty() }
        } else {
            emptyList()
        }
        val baseExtractorArgs = fetchPlan?.extractorArgs.orEmpty()
        val localPotArg = if (resolved.provider == "youtube") {
            YoutubeExtractor.potExtractorArg(config, hotConfig)
        } else {
            null
        }
        val effectiveExtractorArgs = if (localPotArg != null && localPotArg !in baseExtractorArgs) {
            baseExtractorArgs + localPotArg
        } else {
            baseExtractorArgs
        }
        val baseOpts = YtdlpSubtitleOptions(
            url = targetUrl,
            workdir = subDir,
            lang = subtitles.lang,
            auto = subtitles.auto,
            format = if (subtitles.format == "vtt") "vtt" else "srt",
            timeoutMs = min(config.jobTimeoutSeconds.toLong() * 1000L, 120_000L),
            playlistItem = resolvePlaylistItem(resolved, item, fetchPlan),
            extractorArgs = effectiveExtractorArgs,
            extraArgs = youtubeExtra,
            remoteComponents = youtubeRemoteComponents,
            useExtractors = fetchPlan?.useExtractors,
            loadInfoJsonPath = sharedInfoJsonPath,
            allowPrivateAddresses = config.allowPrivateAddresses,
            isCancelled = isCancelled,
        )
        if (sharedInfoJsonPath != null) {
            try {
                return executor.downloadSubtitles(baseOpts)
            } catch (error: Throwable) {
                if (error is CancellationException) throw error
                if (isCancelled() || (error is SeraException && error.code == SeraErrorCode.CANCELLED)) {
                    throw error
                }
                withContext(Dispatchers.IO) {
                    subDir.deleteRecursively()
                    subDir.mkdirs()
                }
            }
        }
        return executor.downloadSubtitles(baseOpts.copy(loadInfoJsonPath = null))
    }
}
