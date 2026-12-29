package dev.sera.node.extractor

import dev.sera.node.model.ExtractionToolsManager
import dev.sera.node.model.FetchPlan
import dev.sera.node.model.NodeRuntimeConfig
import dev.sera.node.model.NodeTaskRunner
import dev.sera.node.model.ProducedFile
import dev.sera.node.model.ProviderHotConfig
import dev.sera.node.model.RemoteTask
import dev.sera.node.model.SeraJson
import dev.sera.node.model.TaskExecutionOutcome
import dev.sera.node.model.TaskProgress
import dev.sera.node.model.isValidTaskId
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.isActive
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import okhttp3.HttpUrl
import java.io.File
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.max
import kotlin.math.min

class SeraNodeTaskRunner(
    private val toolsManager: ExtractionToolsManager,
    executor: MediaCommandExecutor,
    httpFetcher: HttpFetcher,
    private val defaultWorkRoot: File,
) : NodeTaskRunner {

    private val youtubeExtractor = YoutubeExtractor(executor, httpFetcher)
    private val instagramExtractor = InstagramExtractor(executor, httpFetcher)
    private val twitterExtractor = TwitterExtractor(executor, httpFetcher)
    private val tiktokExtractor = TiktokExtractor(executor)
    private val redditExtractor = RedditExtractor(executor, httpFetcher)
    private val twitchExtractor = TwitchExtractor(executor)
    private val vimeoExtractor = VimeoExtractor(executor)
    private val soundcloudExtractor = SoundcloudExtractor(executor)
    private val facebookExtractor = FacebookExtractor(executor)
    private val pinterestExtractor = PinterestExtractor(executor)
    private val bandcampExtractor = BandcampExtractor(executor)
    private val dailymotionExtractor = DailymotionExtractor(executor)
    private val tumblrExtractor = TumblrExtractor(executor)
    private val threadsExtractor = ThreadsExtractor(executor, httpFetcher)
    private val blueskyExtractor = BlueskyExtractor(executor, httpFetcher)
    private val mastodonExtractor = MastodonExtractor(executor, httpFetcher)
    private val snapchatExtractor = SnapchatExtractor(executor)
    private val gdriveExtractor = GoogleDriveExtractor(executor, httpFetcher)
    private val dropboxExtractor = DropboxExtractor(executor, httpFetcher)
    private val mediafireExtractor = MediaFireExtractor(executor, httpFetcher)
    private val megaExtractor = MegaExtractor(executor)
    private val directExtractor = DirectFileExtractor(executor, httpFetcher)
    private val genericExtractor = GenericExtractor(executor, httpFetcher)

    private val extractorsById: Map<String, YtdlpBaseExtractor> = listOf(
        youtubeExtractor,
        instagramExtractor,
        twitterExtractor,
        tiktokExtractor,
        redditExtractor,
        twitchExtractor,
        vimeoExtractor,
        soundcloudExtractor,
        facebookExtractor,
        pinterestExtractor,
        bandcampExtractor,
        dailymotionExtractor,
        tumblrExtractor,
        threadsExtractor,
        blueskyExtractor,
        mastodonExtractor,
        snapchatExtractor,
        gdriveExtractor,
        dropboxExtractor,
        mediafireExtractor,
        megaExtractor,
        directExtractor,
        genericExtractor,
    ).associateBy { it.id }

    private val mediaProcessor = TaskMediaProcessor(
        executor = executor,
        httpFetcher = httpFetcher,
        ffmpegProcessor = FfmpegMediaProcessor(executor),
    )
    private val resolveCache = ResolveCache()

    override suspend fun executeTask(
        task: RemoteTask,
        config: NodeRuntimeConfig,
        hotConfig: ProviderHotConfig?,
        onProgress: suspend (TaskProgress) -> Boolean,
    ): TaskExecutionOutcome {
        val localCancelled = AtomicBoolean(false)

        suspend fun report(
            percent: Double,
            step: String,
            bytesDown: Long? = null,
            bytesTotal: Long? = null,
            speedBytesPerSecond: Double? = null,
            etaSeconds: Double? = null,
        ) {
            currentCoroutineContext().ensureActive()
            val keepGoing = onProgress(
                TaskProgress(
                    percent = percent.coerceIn(0.0, 100.0),
                    step = step,
                    bytesDownloaded = bytesDown,
                    bytesTotal = bytesTotal,
                    speedBytesPerSecond = speedBytesPerSecond?.takeIf { it.isFinite() && it >= 0.0 },
                    etaSeconds = etaSeconds?.takeIf { it.isFinite() && it >= 0.0 },
                ),
            )
            if (!keepGoing) {
                localCancelled.set(true)
                throw seraError(SeraErrorCode.CANCELLED)
            }
        }

        val taskJob = currentCoroutineContext()[Job]
        val isCancelled: () -> Boolean = { localCancelled.get() || taskJob?.isActive == false }

        return try {
            if (!isValidTaskId(task.id)) {
                throw seraError(SeraErrorCode.INVALID_URL, detail = "node: invalid task id")
            }

            val activeProviders = config.providers.map { it.lowercase() }.toSet()
            val requestedProvider = task.providerId.lowercase()
            val providerAllowed = activeProviders.isEmpty() ||
                requestedProvider in activeProviders ||
                ("generic" in activeProviders && requestedProvider != "youtube" && requestedProvider != "instagram")
            if (!providerAllowed) {
                throw seraError(
                    SeraErrorCode.UNSUPPORTED_SOURCE,
                    detail = "node: not configured for ${task.providerId}",
                )
            }

            val parsed = parseUserUrl(task.url, allowPrivateAddresses = config.allowPrivateAddresses)
            val detected = detectProvider(parsed.url)
            if (requestedProvider != "generic" && detected != requestedProvider) {
                throw seraError(
                    SeraErrorCode.UNSUPPORTED_SOURCE,
                    detail = "node: ${parsed.url.host} is not ${task.providerId}",
                )
            }

            val extractor = extractorFor(requestedProvider)
                ?: throw seraError(SeraErrorCode.UNSUPPORTED_SOURCE, detail = "unknown provider ${task.providerId}")

            toolsManager.ensureReady()
            val canonical = extractor.normalize(parsed.url)
            val requireSession = task.requires?.contains("instagram-session") == true

            if (task.kind == "resolve") {
                val resolved = resolveWithCache(
                    extractor = extractor,
                    canonical = canonical,
                    config = config,
                    hotConfig = hotConfig,
                    requireSession = requireSession,
                    isCancelled = isCancelled,
                )
                return TaskExecutionOutcome.Resolved(resolved.media)
            }

            runJobTask(
                task = task,
                extractor = extractor,
                canonical = canonical,
                config = config,
                hotConfig = hotConfig,
                requireSession = requireSession,
                isCancelled = isCancelled,
                report = ::report,
            )
        } catch (cancelled: CancellationException) {
            if (!currentCoroutineContext().isActive && !localCancelled.get()) {
                throw cancelled
            }
            TaskExecutionOutcome.Cancelled
        } catch (error: Throwable) {
            val sera = SeraException.from(error)
            sera.toOutcome()
        }
    }

    private fun extractorFor(providerId: String): YtdlpBaseExtractor? =
        extractorsById[providerId.lowercase()]

    private suspend fun resolveWithCache(
        extractor: YtdlpBaseExtractor,
        canonical: HttpUrl,
        config: NodeRuntimeConfig,
        hotConfig: ProviderHotConfig?,
        requireSession: Boolean,
        isCancelled: () -> Boolean,
    ): ExtractorResolveResult {
        val cacheKey = resolveCache.buildKey(extractor.id, canonical, config, hotConfig)
        return resolveCache.getOrResolve(
            cacheKey = cacheKey,
            requireSession = requireSession,
            isCancelled = isCancelled,
        ) { entryCancelled ->
            executeResolve(
                extractor = extractor,
                canonical = canonical,
                config = config,
                hotConfig = hotConfig,
                requireSession = requireSession,
                isCancelled = entryCancelled,
            )
        }
    }

    private suspend fun executeResolve(
        extractor: YtdlpBaseExtractor,
        canonical: HttpUrl,
        config: NodeRuntimeConfig,
        hotConfig: ProviderHotConfig?,
        requireSession: Boolean,
        isCancelled: () -> Boolean,
    ): ExtractorResolveResult {
        val execContext = ExtractionExecutionContext(
            runtimeConfig = config,
            hotConfig = hotConfig,
            resolveTimeoutMs = (config.jobTimeoutSeconds.coerceAtMost(90) * 1000L).coerceAtLeast(30_000L),
            allowDegraded = false,
            requireSession = requireSession,
            isCancelled = isCancelled,
        )

        val result = try {
            extractor.resolve(canonical, execContext)
        } catch (error: Throwable) {
            if (error is CancellationException) throw error
            val sera = SeraException.from(error)
            val failure = classifyFailure(sera)
            if (
                extractor.id == "instagram" &&
                !requireSession &&
                !isDefinitive(failure) &&
                failure != FailureClass.OUTPUT_ERROR
            ) {
                try {
                    extractor.resolve(canonical, execContext.copy(allowDegraded = true))
                } catch (degradedError: Throwable) {
                    if (degradedError is CancellationException) throw degradedError
                    throw sera
                }
            } else if (
                extractor.id != "generic" &&
                extractor.id != "youtube" &&
                extractor.id != "instagram" &&
                sera.code == SeraErrorCode.UNSUPPORTED_SOURCE
            ) {
                try {
                    val fallback = genericExtractor.resolve(canonical, execContext)
                    fallback.copy(
                        media = fallback.media.copy(
                            provider = extractor.id,
                            providerLabel = extractor.label,
                        ),
                    )
                } catch (fallbackError: Throwable) {
                    if (fallbackError is CancellationException) throw fallbackError
                    val refusal = SeraException.from(fallbackError)
                    if (refusal.detail?.startsWith("robots.txt disallows") == true) throw refusal
                    throw sera
                }
            } else {
                throw sera
            }
        }

        return result.copy(
            media = sanitizeResolvedMedia(
                media = result.media,
                allowPrivateAddresses = config.allowPrivateAddresses,
                fallbackUrl = canonical.toString(),
            ),
        )
    }

    private suspend fun runJobTask(
        task: RemoteTask,
        extractor: YtdlpBaseExtractor,
        canonical: HttpUrl,
        config: NodeRuntimeConfig,
        hotConfig: ProviderHotConfig?,
        requireSession: Boolean,
        isCancelled: () -> Boolean,
        report: suspend (Double, String, Long?, Long?, Double?, Double?) -> Unit,
    ): TaskExecutionOutcome {
        report(0.0, "Reading the link", null, null, null, null)

        val resolveResult = resolveWithCache(
            extractor = extractor,
            canonical = canonical,
            config = config,
            hotConfig = hotConfig,
            requireSession = requireSession,
            isCancelled = isCancelled,
        )
        val resolved = resolveResult.media
        val selections = taskSelections(task, resolved.items.size)
        if (selections.isEmpty()) {
            throw seraError(SeraErrorCode.INVALID_URL, detail = "job task carried no plan keys")
        }
        val trim = validateTaskTrim(task.trim)
        val subtitles = validateTaskSubtitles(task.subtitles)
        val matched = selections.map { matchSelection(resolved, it) }
        assertWithinLimits(matched, config)

        val workRootBase = if (config.workDirPath.isNotBlank()) File(config.workDirPath) else defaultWorkRoot
        val workspaceDir = withContext(Dispatchers.IO) {
            val canonicalRoot = workRootBase.canonicalFile
            val candidate = File(canonicalRoot, "job-${task.id}").canonicalFile
            val rootPrefix = canonicalRoot.path.trimEnd(File.separatorChar) + File.separatorChar
            if (!candidate.path.startsWith(rootPrefix)) {
                throw seraError(SeraErrorCode.INVALID_URL, detail = "node: unsafe workspace path")
            }
            candidate.deleteRecursively()
            File(candidate, "work").mkdirs()
            File(candidate, "out").mkdirs()
            candidate
        }
        val scratchDir = File(workspaceDir, "work")
        val outputDir = File(workspaceDir, "out")
        val rawInfoJson = resolveResult.rawInfoJson?.takeIf { it.isNotEmpty() }
        val rawInfoJsonRoot: JsonObject? = if (rawInfoJson != null) {
            withContext(Dispatchers.Default) {
                runCatching { SeraJson.parseToJsonElement(rawInfoJson) as? JsonObject }.getOrNull()
            }
        } else {
            null
        }
        val sharedInfoJsonPath: File? = withContext(Dispatchers.IO) {
            val needsInfoJson = rawInfoJson != null &&
                matched.any { pair ->
                    pair.plan.fetch is FetchPlan.Ytdlp ||
                        pair.item.plans.any { it.fetch is FetchPlan.Ytdlp }
                }
            if (needsInfoJson) {
                File(workspaceDir, "info.json").also {
                    it.writeText(rawInfoJson, Charsets.UTF_8)
                }
            } else {
                null
            }
        }

        return try {
            val totalFiles = matched.size
            val itemFractions = DoubleArray(totalFiles)
            var lastReportedPercent = 0.0
            val progressLock = Any()

            fun computeJobPercent(index: Int, fraction: Double): Double = synchronized(progressLock) {
                itemFractions[index] = fraction.coerceIn(0.0, 1.0)
                val sum = itemFractions.sum()
                val percent = min(99.0, max(lastReportedPercent, (sum / totalFiles.toDouble()) * 100.0))
                lastReportedPercent = percent
                percent
            }

            val itemResults = coroutineScope {
                val heavyConcurrency = min(max(1, config.preferredCapacity), totalFiles)
                val directCap = if (config.isMeteredNetwork) 4 else 6
                val directConcurrency = min(max(heavyConcurrency, directCap), totalFiles)
                val heavySemaphore = Semaphore(heavyConcurrency)
                val directSemaphore = Semaphore(directConcurrency)
                matched.mapIndexed { index, pair ->
                    val isLightweightDirect = pair.plan.fetch is FetchPlan.Direct &&
                        pair.plan.convert == null &&
                        trim == null &&
                        subtitles?.only != true
                    val permitSemaphore = if (isLightweightDirect) directSemaphore else heavySemaphore
                    async {
                        permitSemaphore.withPermit {
                            mediaProcessor.processSingleItem(
                                index = index,
                                item = pair.item,
                                plan = pair.plan,
                                resolved = resolved,
                                sharedInfoJsonPath = sharedInfoJsonPath,
                                rawInfoJsonRoot = rawInfoJsonRoot,
                                trim = trim,
                                subtitles = subtitles,
                                config = config,
                                hotConfig = hotConfig,
                                scratchDir = scratchDir,
                                isCancelled = isCancelled,
                                onFraction = { fraction, step, down, total, speed, eta ->
                                    val runnerPct = computeJobPercent(index, fraction)
                                    val scaledPct = min(85.0, (runnerPct / 100.0) * 85.0)
                                    report(scaledPct, step, down, total, speed, eta)
                                },
                            )
                        }
                    }
                }.awaitAll()
            }

            val verifiedPaths = HashSet<String>()
            val produced = withContext(Dispatchers.IO) {
                val taken = HashSet<String>()
                val out = ArrayList<ProducedFile>(totalFiles * 2)

                for (res in itemResults) {
                    when (res) {
                        is ItemExecutionResult.Subtitles -> {
                            val subSpec = subtitles
                                ?: throw seraError(SeraErrorCode.INVALID_URL, detail = "missing subtitles spec")
                            val baseName = outputFilenameFor(task, resolved, res.item, res.plan, res.file, totalFiles)
                            val name = dedupeFilename(assertSafeFilename(subtitleName(baseName, subSpec.lang)), taken)
                            val dest = File(outputDir, name)
                            moveFile(res.file, dest)
                            out.add(
                                ProducedFile(
                                    name = name,
                                    mimeType = mimeTypeFor(name),
                                    filePath = dest.absolutePath,
                                    sizeBytes = dest.length(),
                                ),
                            )
                        }
                        is ItemExecutionResult.Media -> {
                            val name = dedupeFilename(
                                assertSafeFilename(outputFilenameFor(task, resolved, res.item, res.usedPlan, res.file, totalFiles)),
                                taken,
                            )
                            val dest = File(outputDir, name)
                            moveFile(res.file, dest)
                            if (res.probedValid) {
                                verifiedPaths.add(dest.absolutePath)
                            }
                            out.add(
                                ProducedFile(
                                    name = name,
                                    mimeType = mimeTypeFor(name),
                                    filePath = dest.absolutePath,
                                    sizeBytes = dest.length(),
                                ),
                            )
                            if (res.subtitleFile != null && subtitles != null) {
                                val subExt = ".${subtitles.format}"
                                val subBase = if (Regex("""\.[^.]+$""").containsMatchIn(name)) {
                                    name.replace(Regex("""\.[^.]+$"""), subExt)
                                } else {
                                    "$name$subExt"
                                }
                                val subName = dedupeFilename(assertSafeFilename(subtitleName(subBase, subtitles.lang)), taken)
                                val subDest = File(outputDir, subName)
                                moveFile(res.subtitleFile, subDest)
                                out.add(
                                    ProducedFile(
                                        name = subName,
                                        mimeType = mimeTypeFor(subName),
                                        filePath = subDest.absolutePath,
                                        sizeBytes = subDest.length(),
                                    ),
                                )
                            }
                        }
                    }
                }

                scratchDir.deleteRecursively()
                out
            }
            mediaProcessor.validateProduced(produced, config.maxFilesizeBytes, verifiedPaths, isCancelled)

            if (produced.isEmpty()) {
                throw seraError(SeraErrorCode.MEDIA_UNAVAILABLE, detail = "job produced no files")
            }
            TaskExecutionOutcome.JobFiles(
                files = produced,
                cleanupDirPath = workspaceDir.absolutePath,
            )
        } catch (error: Throwable) {
            withContext(NonCancellable + Dispatchers.IO) {
                runCatching { workspaceDir.deleteRecursively() }
            }
            throw error
        }
    }
}
