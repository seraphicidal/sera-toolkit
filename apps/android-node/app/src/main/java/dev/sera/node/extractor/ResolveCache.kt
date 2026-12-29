package dev.sera.node.extractor

import dev.sera.node.model.NodeRuntimeConfig
import dev.sera.node.model.ProviderHotConfig
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.launch
import okhttp3.HttpUrl
import java.security.MessageDigest
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import kotlin.coroutines.ContinuationInterceptor

private const val RESOLVE_CACHE_TTL_MS = 10 * 60_000L
private const val RESOLVE_CACHE_MAX_ENTRIES = 24
private const val RESOLVE_CACHE_MAX_JSON_BYTES = 8L * 1024L * 1024L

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

internal class ResolveCache {
    private val cacheLock = Any()
    private val cache = LinkedHashMap<String, CachedResolution>(32, 0.75f, true)
    private var cacheBytes = 0L
    private val inFlightLock = Any()
    private val inFlight = ConcurrentHashMap<String, InFlightResolve>()

    fun buildKey(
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

    suspend fun getOrResolve(
        cacheKey: String,
        requireSession: Boolean,
        isCancelled: () -> Boolean,
        produce: suspend (isEntryCancelled: () -> Boolean) -> ExtractorResolveResult,
    ): ExtractorResolveResult {
        if (isCancelled()) throw seraError(SeraErrorCode.CANCELLED)
        val ttlNs = TimeUnit.MILLISECONDS.toNanos(RESOLVE_CACHE_TTL_MS)
        val nowNs = System.nanoTime()
        synchronized(cacheLock) {
            val cached = cache[cacheKey]
            if (cached != null) {
                if (nowNs - cached.resolvedAtNs < ttlNs) {
                    if (!cached.degraded || !requireSession) {
                        return cached.result
                    }
                } else {
                    cache.remove(cacheKey)
                    cacheBytes = (cacheBytes - cached.jsonBytes).coerceAtLeast(0L)
                }
            }
        }

        val inFlightKey = "$cacheKey|reqSess=$requireSession"
        val callerDispatcher = currentCoroutineContext()[ContinuationInterceptor] ?: Dispatchers.Default
        val entry: InFlightResolve
        var startJob = false
        synchronized(inFlightLock) {
            val existing = inFlight[inFlightKey]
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
                        val resolved = produce { entryCancelled.get() }
                        store(cacheKey, ttlNs, resolved)
                        deferred.complete(resolved)
                    } catch (cancelled: CancellationException) {
                        deferred.cancel(cancelled)
                        throw cancelled
                    } catch (error: Throwable) {
                        deferred.completeExceptionally(error)
                    } finally {
                        synchronized(inFlightLock) {
                            if (inFlight[inFlightKey] === created) {
                                inFlight.remove(inFlightKey)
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
                inFlight[inFlightKey] = created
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
                        if (inFlight[inFlightKey] === entry) {
                            inFlight.remove(inFlightKey)
                        }
                        entry.job.cancel()
                        entry.deferred.cancel()
                    }
                }
            }
        }
    }

    private fun store(
        cacheKey: String,
        ttlNs: Long,
        sanitizedResult: ExtractorResolveResult,
    ) {
        val wasDegraded = sanitizedResult.media.metadata?.get("degraded") != null
        val rawBytes = (sanitizedResult.rawInfoJson?.length?.toLong() ?: 0L) * 2L
        val storedResult = if (rawBytes > RESOLVE_CACHE_MAX_JSON_BYTES) {
            sanitizedResult.copy(rawInfoJson = null)
        } else {
            sanitizedResult
        }
        val storedBytes = if (storedResult.rawInfoJson != null) rawBytes else 0L
        val storeTimeNs = System.nanoTime()
        synchronized(cacheLock) {
            val iter = cache.entries.iterator()
            while (iter.hasNext()) {
                val entry = iter.next()
                if (storeTimeNs - entry.value.resolvedAtNs >= ttlNs) {
                    cacheBytes = (cacheBytes - entry.value.jsonBytes).coerceAtLeast(0L)
                    iter.remove()
                }
            }
            cache.remove(cacheKey)?.let { previous ->
                cacheBytes = (cacheBytes - previous.jsonBytes).coerceAtLeast(0L)
            }
            while (
                cache.isNotEmpty() &&
                (cache.size >= RESOLVE_CACHE_MAX_ENTRIES || cacheBytes + storedBytes > RESOLVE_CACHE_MAX_JSON_BYTES)
            ) {
                val eldest = cache.entries.iterator().next()
                cacheBytes = (cacheBytes - eldest.value.jsonBytes).coerceAtLeast(0L)
                cache.remove(eldest.key)
            }
            cache[cacheKey] = CachedResolution(
                result = storedResult,
                resolvedAtNs = storeTimeNs,
                degraded = wasDegraded,
                jsonBytes = storedBytes,
            )
            cacheBytes += storedBytes
        }
    }

    private fun shortHash(value: String): String {
        if (value.isEmpty()) return ""
        val digest = MessageDigest.getInstance("SHA-256").digest(value.toByteArray(Charsets.UTF_8))
        return digest.take(8).joinToString("") { "%02x".format(it) }
    }
}
