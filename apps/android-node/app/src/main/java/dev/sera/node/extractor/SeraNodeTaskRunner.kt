package dev.sera.node.extractor

import dev.sera.node.model.ConversionSpec
import dev.sera.node.model.ExtractionToolsManager
import dev.sera.node.model.FetchPlan
import dev.sera.node.model.NodeRuntimeConfig
import dev.sera.node.model.NodeTaskRunner
import dev.sera.node.model.ProducedFile
import dev.sera.node.model.ProviderHotConfig
import dev.sera.node.model.RemoteSubtitleSpec
import dev.sera.node.model.RemoteTask
import dev.sera.node.model.RemoteTrimRange
import dev.sera.node.model.ResolvedItem
import dev.sera.node.model.ResolvedMedia
import dev.sera.node.model.ResolvedPlan
import dev.sera.node.model.TaskExecutionOutcome
import dev.sera.node.model.TaskProgress
import dev.sera.node.model.isValidTaskId
import dev.sera.node.model.planKey
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import okhttp3.HttpUrl
import java.io.File
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.MessageDigest
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import kotlin.coroutines.ContinuationInterceptor
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToLong

private const val DOWNLOAD_SHARE = 0.85
private const val NODE_DOWNLOAD_SCALE = 0.85
private const val RESOLVE_CACHE_TTL_MS = 5 * 60_000L
private const val RESOLVE_CACHE_MAX_ENTRIES = 20
private const val RESOLVE_CACHE_MAX_JSON_BYTES = 8L * 1024L * 1024L
private const val SECTION_STARTUP_GRACE_MS = 45_000L
private const val SECTION_STALL_MS = 20_000L
private const val DEFAULT_MAX_DURATION_SECONDS = 4 * 60 * 60
private const val MAX_WIRE_ITEMS = 200
private const val MAX_WIRE_PLANS_PER_ITEM = 64
private const val MAX_WIRE_SUBTITLES_PER_ITEM = 100
private const val MAX_WIRE_EXTRACTOR_ARGS = 20
private val VALID_SUBTITLE_LANG = Regex("""^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$""")
private val SAFE_WIRE_USE_EXTRACTORS = Regex("""^[A-Za-z0-9][A-Za-z0-9_.:,+-]{0,99}$""")
private val SAFE_WIRE_SELECTOR = Regex("""^[A-Za-z0-9_+.*\[\]=!<>~^:,\s/-]{1,500}$""")
private val VALID_AUDIO_ID = Regex("""^[A-Za-z0-9_.-]+$""")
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

data class TaskSelection(
    val itemIndex: Int,
    val sourceId: String? = null,
    val planKey: String,
)

data class MatchedSelection(
    val item: ResolvedItem,
    val plan: ResolvedPlan,
)

private data class CachedResolution(
    val result: ExtractorResolveResult,
    val resolvedAtNs: Long,
    val degraded: Boolean,
    val jsonBytes: Long,
)

private class InFlightResolve(
    val job: Job,
    val deferred: CompletableDeferred<ExtractorResolveResult>,
    val cancelled: AtomicBoolean = AtomicBoolean(false),
    val waiters: AtomicInteger = AtomicInteger(1),
)

private sealed interface ItemExecutionResult {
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
    ) : ItemExecutionResult
}

class SeraNodeTaskRunner(
    private val toolsManager: ExtractionToolsManager,
    private val executor: MediaCommandExecutor,
    private val httpFetcher: HttpFetcher,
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

    private val ffmpegProcessor = FfmpegMediaProcessor(executor)
    private val resolveCacheLock = Any()
    private val resolveCache = LinkedHashMap<String, CachedResolution>(24, 0.75f, true)
    private var resolveCacheBytes = 0L
    private val inFlightLock = Any()
    private val inFlightResolves = ConcurrentHashMap<String, InFlightResolve>()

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

    private fun buildResolveCacheKey(
        extractorId: String,
        canonical: HttpUrl,
        config: NodeRuntimeConfig,
        hotConfig: ProviderHotConfig?,
    ): String {
        val fingerprint = when (extractorId) {
            "instagram" -> {
                val igHot = hotConfig?.instagram
                "ig:${shortHash(config.instagramSessionId.orEmpty())}|${igHot?.webApiAppId.orEmpty()}|${igHot?.userAgent.orEmpty()}|${igHot?.cdnHosts.orEmpty().joinToString(",")}|${igHot?.strategyOrder.orEmpty().joinToString(",")}"
            }
            "youtube" -> "yt:${config.youtubePlayerClients.orEmpty()}|${config.youtubePotProviderUrl.orEmpty()}|${hotConfig?.youtube?.playerClients.orEmpty().joinToString(",")}|${hotConfig?.youtube?.potProviderUrl.orEmpty()}|${hotConfig?.youtube?.extraArgs.orEmpty().joinToString("\u001F")}|${hotConfig?.youtube?.remoteComponents.orEmpty().joinToString(",")}"
            "reddit" -> "rd:${config.redditClientId.orEmpty()}|${shortHash(config.redditClientSecret.orEmpty())}"
            else -> ""
        }
        return "$extractorId|$canonical|${config.allowPrivateAddresses}|$fingerprint"
    }

    private suspend fun resolveWithCache(
        extractor: YtdlpBaseExtractor,
        canonical: HttpUrl,
        config: NodeRuntimeConfig,
        hotConfig: ProviderHotConfig?,
        requireSession: Boolean,
        isCancelled: () -> Boolean,
    ): ExtractorResolveResult {
        if (isCancelled()) throw seraError(SeraErrorCode.CANCELLED)
        val cacheKey = buildResolveCacheKey(extractor.id, canonical, config, hotConfig)
        val ttlNs = TimeUnit.MILLISECONDS.toNanos(RESOLVE_CACHE_TTL_MS)
        val nowNs = System.nanoTime()
        synchronized(resolveCacheLock) {
            val cached = resolveCache[cacheKey]
            if (cached != null) {
                if (nowNs - cached.resolvedAtNs < ttlNs) {
                    if (!cached.degraded || !requireSession) {
                        return cached.result
                    }
                } else {
                    resolveCache.remove(cacheKey)
                    resolveCacheBytes = (resolveCacheBytes - cached.jsonBytes).coerceAtLeast(0L)
                }
            }
        }

        val inFlightKey = "$cacheKey|reqSess=$requireSession"
        val callerDispatcher = currentCoroutineContext()[ContinuationInterceptor] ?: Dispatchers.Default
        val entry: InFlightResolve
        var startJob = false
        synchronized(inFlightLock) {
            val existing = inFlightResolves[inFlightKey]
            if (existing != null && !existing.cancelled.get() && !existing.deferred.isCompleted) {
                existing.waiters.incrementAndGet()
                entry = existing
            } else {
                val entryCancelled = AtomicBoolean(false)
                val deferred = CompletableDeferred<ExtractorResolveResult>()
                val scope = CoroutineScope(SupervisorJob() + callerDispatcher)
                lateinit var created: InFlightResolve
                val job = scope.launch(start = CoroutineStart.LAZY) {
                    try {
                        val resolved = executeResolveAndCache(
                            cacheKey = cacheKey,
                            ttlNs = ttlNs,
                            extractor = extractor,
                            canonical = canonical,
                            config = config,
                            hotConfig = hotConfig,
                            requireSession = requireSession,
                            isCancelled = { entryCancelled.get() },
                        )
                        deferred.complete(resolved)
                    } catch (cancelled: CancellationException) {
                        deferred.cancel(cancelled)
                        throw cancelled
                    } catch (error: Throwable) {
                        deferred.completeExceptionally(error)
                    } finally {
                        synchronized(inFlightLock) {
                            if (inFlightResolves[inFlightKey] === created) {
                                inFlightResolves.remove(inFlightKey)
                            }
                        }
                    }
                }
                created = InFlightResolve(
                    job = job,
                    deferred = deferred,
                    cancelled = entryCancelled,
                    waiters = AtomicInteger(1),
                )
                inFlightResolves[inFlightKey] = created
                entry = created
                startJob = true
            }
        }
        if (startJob) {
            entry.job.start()
        }
        return try {
            entry.deferred.await()
        } finally {
            val remaining = entry.waiters.decrementAndGet()
            if (remaining <= 0 && !entry.deferred.isCompleted) {
                synchronized(inFlightLock) {
                    if (entry.waiters.get() <= 0 && !entry.deferred.isCompleted) {
                        entry.cancelled.set(true)
                        if (inFlightResolves[inFlightKey] === entry) {
                            inFlightResolves.remove(inFlightKey)
                        }
                        entry.job.cancel()
                        entry.deferred.cancel()
                    }
                }
            }
        }
    }

    private suspend fun executeResolveAndCache(
        cacheKey: String,
        ttlNs: Long,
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

        val wasDegraded = result.media.metadata?.get("degraded") != null

        val sanitizedResult = result.copy(
            media = sanitizeResolvedMedia(
                media = result.media,
                allowPrivateAddresses = config.allowPrivateAddresses,
                fallbackUrl = canonical.toString(),
            ),
        )
        val rawBytes = (sanitizedResult.rawInfoJson?.length?.toLong() ?: 0L) * 2L
        val storedResult = if (rawBytes > RESOLVE_CACHE_MAX_JSON_BYTES) {
            sanitizedResult.copy(rawInfoJson = null)
        } else {
            sanitizedResult
        }
        val storedBytes = if (storedResult.rawInfoJson != null) rawBytes else 0L
        val storeTimeNs = System.nanoTime()
        synchronized(resolveCacheLock) {
            val iter = resolveCache.entries.iterator()
            while (iter.hasNext()) {
                val entry = iter.next()
                if (storeTimeNs - entry.value.resolvedAtNs >= ttlNs) {
                    resolveCacheBytes = (resolveCacheBytes - entry.value.jsonBytes).coerceAtLeast(0L)
                    iter.remove()
                }
            }
            resolveCache.remove(cacheKey)?.let { previous ->
                resolveCacheBytes = (resolveCacheBytes - previous.jsonBytes).coerceAtLeast(0L)
            }
            while (
                resolveCache.isNotEmpty() &&
                (resolveCache.size >= RESOLVE_CACHE_MAX_ENTRIES || resolveCacheBytes + storedBytes > RESOLVE_CACHE_MAX_JSON_BYTES)
            ) {
                val eldest = resolveCache.entries.iterator().next()
                resolveCacheBytes = (resolveCacheBytes - eldest.value.jsonBytes).coerceAtLeast(0L)
                resolveCache.remove(eldest.key)
            }
            resolveCache[cacheKey] = CachedResolution(
                result = storedResult,
                resolvedAtNs = storeTimeNs,
                degraded = wasDegraded,
                jsonBytes = storedBytes,
            )
            resolveCacheBytes += storedBytes
        }
        return sanitizedResult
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
        val sharedInfoJsonPath: File? = withContext(Dispatchers.IO) {
            val needsInfoJson = !resolveResult.rawInfoJson.isNullOrEmpty() &&
                matched.any { pair ->
                    pair.plan.fetch is FetchPlan.Ytdlp ||
                        pair.item.plans.any { it.fetch is FetchPlan.Ytdlp }
                }
            if (needsInfoJson) {
                File(workspaceDir, "info.json").also {
                    it.writeText(resolveResult.rawInfoJson!!, Charsets.UTF_8)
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
                            processSingleItem(
                                index = index,
                                item = pair.item,
                                plan = pair.plan,
                                task = task,
                                resolved = resolved,
                                sharedInfoJsonPath = sharedInfoJsonPath,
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

            val produced = withContext(Dispatchers.IO) {
                val taken = HashSet<String>()
                val out = ArrayList<ProducedFile>(totalFiles * 2)

                for (res in itemResults) {
                    when (res) {
                        is ItemExecutionResult.Subtitles -> {
                            val baseName = nameFor(task, resolved, res.item, res.plan, res.file, totalFiles)
                            val name = dedupeFilename(assertSafeFilename(subtitleName(baseName, subtitles!!.lang)), taken)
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
                                assertSafeFilename(nameFor(task, resolved, res.item, res.usedPlan, res.file, totalFiles)),
                                taken,
                            )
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
            validateProduced(produced, config.maxFilesizeBytes, isCancelled)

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

    private suspend fun processSingleItem(
        index: Int,
        item: ResolvedItem,
        plan: ResolvedPlan,
        task: RemoteTask,
        resolved: ResolvedMedia,
        sharedInfoJsonPath: File?,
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
                val (downloaded, usedPlan) = fetchWithFallback(
                    scratchDir = scratchDir,
                    resolved = resolved,
                    item = item,
                    requestedPlan = plan,
                    index = index,
                    sharedInfoJsonPath = sharedInfoJsonPath,
                    trim = trim,
                    embedSubtitles = subtitles?.takeIf { it.format == "embed" },
                    config = config,
                    hotConfig = hotConfig,
                    isCancelled = isCancelled,
                    onFraction = onFraction,
                )

                val converted = if (usedPlan.convert != null) {
                    val out = convertOne(
                        input = downloaded,
                        spec = usedPlan.convert,
                        scratchDir = scratchDir,
                        index = index,
                        durationSeconds = item.duration,
                        config = config,
                        isCancelled = isCancelled,
                        onFraction = onFraction,
                    )
                    if (out != downloaded) {
                        withContext(Dispatchers.IO) { downloaded.delete() }
                    }
                    out
                } else {
                    downloaded
                }

                val finished = if (usedPlan.kind == "audio") {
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
                    }
                    tagged
                } else {
                    coverDeferred?.cancel()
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
                )
            } catch (error: Throwable) {
                coverDeferred?.cancel()
                throw error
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
        trim: RemoteTrimRange?,
        embedSubtitles: RemoteSubtitleSpec?,
        config: NodeRuntimeConfig,
        hotConfig: ProviderHotConfig?,
        isCancelled: () -> Boolean,
        onFraction: suspend (Double, String, Long?, Long?, Double?, Double?) -> Unit,
    ): Pair<File, ResolvedPlan> {
        val candidates = listOf(requestedPlan) + lowerQualityAlternatives(item, requestedPlan)
        for (attempt in candidates.indices) {
            val candidate = candidates[attempt]
            try {
                val path = fetchOne(
                    scratchDir = scratchDir,
                    resolved = resolved,
                    item = item,
                    plan = candidate,
                    index = index,
                    sharedInfoJsonPath = sharedInfoJsonPath,
                    trim = trim,
                    embedSubtitles = embedSubtitles,
                    config = config,
                    hotConfig = hotConfig,
                    isCancelled = isCancelled,
                    onFraction = onFraction,
                )
                return path to candidate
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
        trim: RemoteTrimRange?,
        embedSubtitles: RemoteSubtitleSpec?,
        config: NodeRuntimeConfig,
        hotConfig: ProviderHotConfig?,
        isCancelled: () -> Boolean,
        onFraction: suspend (Double, String, Long?, Long?, Double?, Double?) -> Unit,
    ): File {
        val itemScratch = File(scratchDir, "sel-$index")
        withContext(Dispatchers.IO) { itemScratch.mkdirs() }
        val loadInfoJsonPath: File? = sharedInfoJsonPath

        val step = if (resolved.items.size > 1) "Downloading ${index + 1}" else "Downloading"
        onFraction(0.0, step, null, null, null, null)

        val timeoutMs = config.jobTimeoutSeconds.toLong() * 1000L

        if (plan.fetch is FetchPlan.Direct) {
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
                    plan.fetch.headers?.referer?.takeIf { it.isNotBlank() }?.let { put("Referer", it) }
                    plan.fetch.headers?.origin?.takeIf { it.isNotBlank() }?.let { put("Origin", it) }
                    plan.fetch.headers?.userAgent?.takeIf { it.isNotBlank() }?.let { put("User-Agent", it) }
                }
                try {
                    if (directHeaders.isEmpty()) {
                        httpFetcher.downloadDirect(
                            url = plan.fetch.url,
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
                            url = plan.fetch.url,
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
            if (trim == null) return fetched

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
            return trimmed
        }

        val fetchPlan = plan.fetch as FetchPlan.Ytdlp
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
            return withContext(Dispatchers.IO) { findSingleFile(itemScratch) }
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

        if (sectionOk != null) return sectionOk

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
        return trimmed
    }

    private suspend fun convertOne(
        input: File,
        spec: ConversionSpec,
        scratchDir: File,
        index: Int,
        durationSeconds: Double?,
        config: NodeRuntimeConfig,
        isCancelled: () -> Boolean,
        onFraction: suspend (Double, String, Long?, Long?, Double?, Double?) -> Unit,
    ): File {
        val target = targetExtension(spec)
        val output = File(File(scratchDir, "sel-$index"), "converted.$target")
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
        return executor.downloadSubtitles(
            YtdlpSubtitleOptions(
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
                allowPrivateAddresses = config.allowPrivateAddresses,
                isCancelled = isCancelled,
            ),
        )
    }

    private suspend fun validateProduced(
        produced: List<ProducedFile>,
        maxFilesizeBytes: Long,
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
            if (ext in VALIDATED_AUDIO_VIDEO_EXTS) {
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

    private fun nameFor(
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
}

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

private fun assertWithinLimits(matched: List<MatchedSelection>, config: NodeRuntimeConfig) {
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

private fun assertSubtitlesOffered(item: ResolvedItem, subtitles: RemoteSubtitleSpec) {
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
    return kotlin.math.abs(actual - expected) <= max(1.0, expected * 0.1)
}

private suspend fun CoroutineScope.watchDirectoryGrowth(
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

private fun findSingleFile(directory: File): File {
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

private fun renameToActualFormat(path: File, claimed: String): File {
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

private fun moveFile(source: File, destination: File) {
    destination.parentFile?.mkdirs()
    try {
        Files.move(source.toPath(), destination.toPath(), StandardCopyOption.REPLACE_EXISTING)
    } catch (_: Exception) {
        source.copyTo(destination, overwrite = true)
        source.delete()
    }
}

private fun targetExtension(spec: ConversionSpec): String =
    when (spec) {
        is ConversionSpec.Audio -> spec.container
        is ConversionSpec.Remux -> spec.container
        is ConversionSpec.Video -> spec.container
        is ConversionSpec.Gif -> "gif"
    }

private fun stepForPostprocessor(name: String, plan: ResolvedPlan): String =
    when (name) {
        "Merger" -> "Merging video and audio"
        "ExtractAudio" -> "Converting to ${plan.container.uppercase()}"
        "VideoRemuxer" -> "Remuxing to ${plan.container.uppercase()}"
        "MoveFiles" -> "Finishing up"
        else -> "Processing"
    }

private fun shortHash(value: String): String {
    if (value.isEmpty()) return ""
    val digest = MessageDigest.getInstance("SHA-256").digest(value.toByteArray(Charsets.UTF_8))
    return digest.take(8).joinToString("") { "%02x".format(it) }
}

private val SAFE_USER_AGENT = Regex("""^[\x20-\x7e]{1,512}$""")

private fun sanitizeFetchHeaders(
    headers: dev.sera.node.model.FetchHeaders?,
    allowPrivateAddresses: Boolean,
): dev.sera.node.model.FetchHeaders? {
    if (headers == null) return null
    val referer = validateProviderUrl(headers.referer, allowPrivateAddresses = allowPrivateAddresses)
    val origin = validateProviderUrl(headers.origin, allowPrivateAddresses = allowPrivateAddresses)
        ?.takeIf { it.length <= 512 }
    val userAgent = headers.userAgent?.trim()?.takeIf {
        it.isNotEmpty() && !it.startsWith("-") && SAFE_USER_AGENT.matches(it)
    }
    if (referer == null && origin == null && userAgent == null) return null
    return dev.sera.node.model.FetchHeaders(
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
            if (!VALID_SUBTITLE_LANG.matches(lang)) {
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
