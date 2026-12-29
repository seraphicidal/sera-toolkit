package dev.sera.toolkit.data

import dev.sera.toolkit.domain.Formatters
import dev.sera.toolkit.model.ApiErrorBody
import dev.sera.toolkit.model.CreateJobRequest
import dev.sera.toolkit.model.ErrorCodes
import dev.sera.toolkit.model.HealthReport
import dev.sera.toolkit.model.Job
import dev.sera.toolkit.model.JobError
import dev.sera.toolkit.model.JobProgress
import dev.sera.toolkit.model.JobState
import dev.sera.toolkit.model.MediaInfo
import dev.sera.toolkit.model.ResolveRequest
import dev.sera.toolkit.model.SeraJson
import dev.sera.toolkit.model.ServiceInfo
import dev.sera.toolkit.model.SseJobEvent
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.buffer
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.ExperimentalSerializationApi
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.decodeFromStream
import okhttp3.Cache
import okhttp3.ConnectionPool
import okhttp3.Dispatcher
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.ResponseBody
import okhttp3.sse.EventSource
import okhttp3.sse.EventSourceListener
import okhttp3.sse.EventSources
import java.io.File
import java.io.IOException
import java.time.Instant
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import kotlin.math.max

class SeraApiException(
    val apiError: JobError,
    val httpStatus: Int? = null,
    val retryAfterSeconds: Long? = null,
) : Exception(apiError.message)

class SeraApiClient(
    httpClientProvider: () -> OkHttpClient = { defaultHttpClient() },
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val sleeper: suspend (Long) -> Unit = { delay(it) },
    private val streamGraceMs: Long = STREAM_GRACE_MS,
    private val pollIntervalMs: Long = POLL_INTERVAL_MS,
    private val maxRateLimitRetries: Int = DEFAULT_RATE_LIMIT_RETRIES,
    private val maxConsecutivePollFailures: Int = DEFAULT_MAX_CONSECUTIVE_POLL_FAILURES,
    private val maxObserveDurationMs: Long = DEFAULT_MAX_OBSERVE_DURATION_MS,
    private val nowMillis: () -> Long = { System.nanoTime() / 1_000_000L },
    private val serviceInfoCacheTtlMs: Long = DEFAULT_SERVICE_INFO_CACHE_TTL_MS,
    private val resolveCacheTtlCapMs: Long = DEFAULT_RESOLVE_CACHE_TTL_CAP_MS,
) {
    constructor(
        httpClient: OkHttpClient,
        ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
        sleeper: suspend (Long) -> Unit = { delay(it) },
        streamGraceMs: Long = STREAM_GRACE_MS,
        pollIntervalMs: Long = POLL_INTERVAL_MS,
        maxRateLimitRetries: Int = DEFAULT_RATE_LIMIT_RETRIES,
        maxConsecutivePollFailures: Int = DEFAULT_MAX_CONSECUTIVE_POLL_FAILURES,
        maxObserveDurationMs: Long = DEFAULT_MAX_OBSERVE_DURATION_MS,
        nowMillis: () -> Long = { System.nanoTime() / 1_000_000L },
        serviceInfoCacheTtlMs: Long = DEFAULT_SERVICE_INFO_CACHE_TTL_MS,
        resolveCacheTtlCapMs: Long = DEFAULT_RESOLVE_CACHE_TTL_CAP_MS,
    ) : this(
        httpClientProvider = { httpClient },
        ioDispatcher = ioDispatcher,
        sleeper = sleeper,
        streamGraceMs = streamGraceMs,
        pollIntervalMs = pollIntervalMs,
        maxRateLimitRetries = maxRateLimitRetries,
        maxConsecutivePollFailures = maxConsecutivePollFailures,
        maxObserveDurationMs = maxObserveDurationMs,
        nowMillis = nowMillis,
        serviceInfoCacheTtlMs = serviceInfoCacheTtlMs,
        resolveCacheTtlCapMs = resolveCacheTtlCapMs,
    )

    private data class CachedServiceInfo(
        val value: ServiceInfo,
        val cachedAtMonoMs: Long,
    )

    private data class CachedMediaInfo(
        val value: MediaInfo,
        val expiresAtMonoMs: Long,
    )

    private val httpClientLazy = lazy(httpClientProvider)
    val httpClient: OkHttpClient
        get() = httpClientLazy.value

    private val sseClientLazy = lazy {
        httpClient.newBuilder()
            .readTimeout(SSE_IDLE_READ_TIMEOUT_MS, TimeUnit.MILLISECONDS)
            .retryOnConnectionFailure(false)
            .build()
    }

    private val serviceInfoCache = ConcurrentHashMap<String, CachedServiceInfo>()
    private val resolveCache = object : LinkedHashMap<String, CachedMediaInfo>(32, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, CachedMediaInfo>?): Boolean {
            return size > MAX_RESOLVE_CACHE_ENTRIES
        }
    }
    private val inFlightResolves = ConcurrentHashMap<String, CompletableDeferred<MediaInfo>>()

    private val json = SeraJson

    private val jsonMediaType = "application/json; charset=utf-8".toMediaType()

    private suspend fun resolvedHttpClient(): OkHttpClient {
        return if (httpClientLazy.isInitialized()) {
            httpClientLazy.value
        } else {
            withContext(ioDispatcher) { httpClientLazy.value }
        }
    }

    private suspend fun resolvedSseClient(): OkHttpClient {
        return if (sseClientLazy.isInitialized()) {
            sseClientLazy.value
        } else {
            withContext(ioDispatcher) { sseClientLazy.value }
        }
    }

    fun invalidateServiceInfoCache(baseUrl: String? = null) {
        if (baseUrl == null) {
            serviceInfoCache.clear()
        } else {
            val normalized = parseBaseUrlOrNull(baseUrl) ?: return
            serviceInfoCache.remove(normalized)
        }
    }

    fun invalidateResolveCache(baseUrl: String? = null) {
        if (baseUrl == null) {
            synchronized(resolveCache) { resolveCache.clear() }
            inFlightResolves.clear()
        } else {
            val normalized = parseBaseUrlOrNull(baseUrl) ?: return
            val prefix = "$normalized\u0000"
            synchronized(resolveCache) {
                resolveCache.keys.removeAll { it.startsWith(prefix) }
            }
            inFlightResolves.keys.removeAll { it.startsWith(prefix) }
        }
    }

    suspend fun fetchHealth(baseUrl: String): HealthReport {
        val request = Request.Builder()
            .url("${requireBaseUrl(baseUrl)}/health")
            .header("Cache-Control", "no-store")
            .get()
            .build()
        return executeJson(request)
    }

    suspend fun fetchServiceInfo(
        baseUrl: String,
        forceRefresh: Boolean = false,
    ): ServiceInfo {
        val normalizedBase = requireBaseUrl(baseUrl)
        val now = nowMillis()
        if (!forceRefresh && serviceInfoCacheTtlMs > 0L) {
            val cached = serviceInfoCache[normalizedBase]
            if (cached != null && now - cached.cachedAtMonoMs < serviceInfoCacheTtlMs) {
                return cached.value
            }
        }
        val request = Request.Builder()
            .url("$normalizedBase/api/info")
            .get()
            .build()
        val loaded = executeJson<ServiceInfo>(request)
        if (serviceInfoCacheTtlMs > 0L) {
            if (serviceInfoCache.size >= MAX_SERVICE_INFO_CACHE_ENTRIES && !serviceInfoCache.containsKey(normalizedBase)) {
                serviceInfoCache.clear()
            }
            serviceInfoCache[normalizedBase] = CachedServiceInfo(
                value = loaded,
                cachedAtMonoMs = nowMillis(),
            )
        }
        return loaded
    }

    private fun resolveCacheKey(normalizedBase: String, url: String): String =
        "$normalizedBase\u0000${url.trim()}"

    private fun lookupResolveCache(key: String): MediaInfo? {
        if (resolveCacheTtlCapMs <= 0L) return null
        val now = nowMillis()
        return synchronized(resolveCache) {
            val entry = resolveCache[key] ?: return@synchronized null
            if (now < entry.expiresAtMonoMs) {
                entry.value
            } else {
                resolveCache.remove(key)
                null
            }
        }
    }

    private fun storeResolveCache(key: String, info: MediaInfo) {
        if (resolveCacheTtlCapMs <= 0L) return
        val halfServerTtlMs = if (info.expiresIn > 0L) {
            info.expiresIn * 500L
        } else {
            DEFAULT_RESOLVE_FALLBACK_TTL_MS
        }
        val ttlMs = halfServerTtlMs.coerceIn(1_000L, resolveCacheTtlCapMs)
        val expiresAt = nowMillis() + ttlMs
        synchronized(resolveCache) {
            resolveCache[key] = CachedMediaInfo(value = info, expiresAtMonoMs = expiresAt)
        }
    }

    private suspend fun fetchMediaInfoNetwork(normalizedBase: String, url: String): MediaInfo {
        val body = json.encodeToString(ResolveRequest(url = url)).toRequestBody(jsonMediaType)
        val request = Request.Builder()
            .url("$normalizedBase/api/media/info")
            .post(body)
            .build()
        return executeJson(request)
    }

    fun prefetchMedia(
        baseUrl: String,
        url: String,
        scope: CoroutineScope,
    ): kotlinx.coroutines.Job? {
        if (resolveCacheTtlCapMs <= 0L) return null
        val normalizedBase = if (baseUrl.isBlank()) {
            DEFAULT_SERVER_URL
        } else {
            parseBaseUrlOrNull(baseUrl) ?: return null
        }
        val cleanUrl = url.trim()
        if (cleanUrl.isEmpty()) return null
        val key = resolveCacheKey(normalizedBase, cleanUrl)
        if (lookupResolveCache(key) != null) return null
        val deferred = CompletableDeferred<MediaInfo>()
        if (inFlightResolves.putIfAbsent(key, deferred) != null) return null
        return scope.launch(ioDispatcher) {
            try {
                val loaded = fetchMediaInfoNetwork(normalizedBase, cleanUrl)
                storeResolveCache(key, loaded)
                deferred.complete(loaded)
            } catch (e: CancellationException) {
                deferred.cancel(e)
                throw e
            } catch (t: Throwable) {
                deferred.completeExceptionally(t)
            } finally {
                inFlightResolves.remove(key, deferred)
            }
        }
    }

    suspend fun resolveMedia(
        baseUrl: String,
        url: String,
        forceRefresh: Boolean = false,
    ): MediaInfo {
        val normalizedBase = requireBaseUrl(baseUrl)
        val cleanUrl = url.trim()
        val key = resolveCacheKey(normalizedBase, cleanUrl)
        if (!forceRefresh && resolveCacheTtlCapMs > 0L) {
            lookupResolveCache(key)?.let { return it }
            val existing = inFlightResolves[key]
            if (existing != null && !existing.isCancelled) {
                try {
                    return existing.await()
                } catch (e: CancellationException) {
                    currentCoroutineContext().ensureActive()
                }
            }
        }
        val ownDeferred = if (!forceRefresh && resolveCacheTtlCapMs > 0L) {
            val created = CompletableDeferred<MediaInfo>()
            if (inFlightResolves.putIfAbsent(key, created) == null) created else null
        } else {
            null
        }
        return try {
            val loaded = fetchMediaInfoNetwork(normalizedBase, cleanUrl)
            storeResolveCache(key, loaded)
            ownDeferred?.complete(loaded)
            loaded
        } catch (e: CancellationException) {
            ownDeferred?.cancel(e)
            throw e
        } catch (t: Throwable) {
            ownDeferred?.completeExceptionally(t)
            throw t
        } finally {
            if (ownDeferred != null) {
                inFlightResolves.remove(key, ownDeferred)
            }
        }
    }

    suspend fun createJob(baseUrl: String, createRequest: CreateJobRequest): Job {
        val body = json.encodeToString(createRequest).toRequestBody(jsonMediaType)
        val request = Request.Builder()
            .url("${requireBaseUrl(baseUrl)}/api/jobs")
            .post(body)
            .build()
        val createdRef = AtomicReference<Job?>(null)
        return try {
            executeJson<Job>(request, onDecoded = { createdRef.set(it) })
        } catch (e: CancellationException) {
            val created = createdRef.get()
            if (created != null) {
                withContext(NonCancellable) {
                    withTimeoutOrNull(REMOTE_CANCEL_TIMEOUT_MS) {
                        cancelJob(baseUrl, created.id)
                    }
                }
            }
            throw e
        }
    }

    suspend fun getJob(baseUrl: String, jobId: String): Job {
        val safeJobId = requireValidJobId(jobId)
        val request = Request.Builder()
            .url("${requireBaseUrl(baseUrl)}/api/jobs/$safeJobId")
            .header("Cache-Control", "no-store")
            .get()
            .build()
        return executeJson(request)
    }

    suspend fun cancelJob(baseUrl: String, jobId: String): Boolean {
        val safeJobId = jobId.takeIf { JOB_ID_PATTERN.matches(it) } ?: return false
        val resolvedBase = if (baseUrl.isBlank()) {
            DEFAULT_SERVER_URL
        } else {
            parseBaseUrlOrNull(baseUrl) ?: return false
        }
        val request = Request.Builder()
            .url("$resolvedBase/api/jobs/$safeJobId")
            .delete()
            .build()
        return try {
            withContext(ioDispatcher) {
                val call = resolvedHttpClient().newCall(request)
                withCallCancellation(call) {
                    call.awaitResponse().use { response ->
                        response.isSuccessful
                    }
                }
            }
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            currentCoroutineContext().ensureActive()
            false
        }
    }

    fun observeJob(
        baseUrl: String,
        jobId: String,
        initialJob: Job? = null,
    ): Flow<Job> = callbackFlow {
        val safeJobId = requireValidJobId(jobId)
        val latestJob = AtomicReference<Job?>(initialJob)
        if (initialJob != null) {
            trySend(initialJob)
            if (initialJob.state.isTerminal) {
                close()
                awaitClose { }
                return@callbackFlow
            }
        }

        val stopped = AtomicBoolean(false)
        val pollingStarted = AtomicBoolean(false)
        val sawStreamEvent = AtomicBoolean(false)
        val eventSourceRef = AtomicReference<EventSource?>(null)
        val pollJobRef = AtomicReference<kotlinx.coroutines.Job?>(null)
        val graceJobRef = AtomicReference<kotlinx.coroutines.Job?>(null)
        val deadlineJobRef = AtomicReference<kotlinx.coroutines.Job?>(null)
        val observeStartedAtMs = nowMillis()
        val failureCap = maxConsecutivePollFailures.coerceAtLeast(1)
        val durationCapMs = maxObserveDurationMs.coerceAtLeast(1L)

        fun applyMonotonic(next: Job): Job {
            return latestJob.updateAndGet { prev ->
                if (
                    prev != null &&
                    !next.state.isTerminal &&
                    prev.state == next.state &&
                    prev.progress.currentFile == next.progress.currentFile &&
                    prev.progress.percent > next.progress.percent
                ) {
                    next.copy(progress = next.progress.copy(percent = prev.progress.percent))
                } else {
                    next
                }
            } ?: next
        }

        fun finishStream() {
            if (stopped.compareAndSet(false, true)) {
                eventSourceRef.getAndSet(null)?.cancel()
                graceJobRef.getAndSet(null)?.cancel()
                deadlineJobRef.getAndSet(null)?.cancel()
                pollJobRef.getAndSet(null)?.cancel()
                close()
            }
        }

        fun emitTerminalFailure(error: JobError, state: JobState = JobState.FAILED) {
            val nowIso = Instant.now().toString()
            val prev = latestJob.get()
            val synthetic = Job(
                id = safeJobId,
                state = state,
                step = if (state == JobState.EXPIRED) "Expired" else "Failed",
                progress = prev?.progress ?: JobProgress(percent = 0.0),
                provider = prev?.provider ?: "generic",
                createdAt = prev?.createdAt ?: nowIso,
                updatedAt = nowIso,
                error = error,
            )
            latestJob.set(synthetic)
            trySend(synthetic)
            finishStream()
        }

        fun startPolling() {
            if (stopped.get() || !pollingStarted.compareAndSet(false, true)) return
            graceJobRef.getAndSet(null)?.cancel()
            eventSourceRef.getAndSet(null)?.cancel()

            val launchedPoll = launch(ioDispatcher) {
                var currentDelayMs = pollIntervalMs
                var consecutiveFailures = 0
                while (isActive && !stopped.get()) {
                    if (nowMillis() - observeStartedAtMs >= durationCapMs) {
                        emitTerminalFailure(POLL_TIMEOUT_FAILURE)
                        return@launch
                    }
                    try {
                        val next = applyMonotonic(getJob(baseUrl, safeJobId))
                        if (consecutiveFailures > 0) {
                            consecutiveFailures = 0
                            currentDelayMs = pollIntervalMs
                        }
                        trySend(next)
                        if (next.state.isTerminal) {
                            finishStream()
                            return@launch
                        }
                        if (nowMillis() - observeStartedAtMs >= durationCapMs) {
                            emitTerminalFailure(POLL_TIMEOUT_FAILURE)
                            return@launch
                        }
                        sleeper(currentDelayMs)
                    } catch (e: CancellationException) {
                        throw e
                    } catch (e: SeraApiException) {
                        if (!e.apiError.retryable) {
                            val syntheticState = when {
                                e.apiError.code == ErrorCodes.EXPIRED -> JobState.EXPIRED
                                e.httpStatus == 404 || e.apiError.code == ErrorCodes.NOT_FOUND -> JobState.EXPIRED
                                else -> JobState.FAILED
                            }
                            emitTerminalFailure(e.apiError, syntheticState)
                            return@launch
                        }
                        consecutiveFailures += 1
                        if (consecutiveFailures >= failureCap) {
                            emitTerminalFailure(e.apiError)
                            return@launch
                        }
                        if (nowMillis() - observeStartedAtMs >= durationCapMs) {
                            emitTerminalFailure(POLL_TIMEOUT_FAILURE)
                            return@launch
                        }
                        val retryMs = e.retryAfterSeconds?.times(1000L)
                        currentDelayMs = if (retryMs != null && retryMs > 0L) {
                            retryMs.coerceAtMost(MAX_RETRY_AFTER_MS)
                        } else {
                            (currentDelayMs * 2L).coerceAtMost(MAX_POLL_INTERVAL_MS)
                        }
                        sleeper(currentDelayMs)
                    } catch (_: Exception) {
                        consecutiveFailures += 1
                        if (consecutiveFailures >= failureCap) {
                            emitTerminalFailure(NETWORK_FAILURE)
                            return@launch
                        }
                        if (nowMillis() - observeStartedAtMs >= durationCapMs) {
                            emitTerminalFailure(POLL_TIMEOUT_FAILURE)
                            return@launch
                        }
                        currentDelayMs = (currentDelayMs * 2L).coerceAtMost(MAX_POLL_INTERVAL_MS)
                        sleeper(currentDelayMs)
                    }
                }
            }
            pollJobRef.set(launchedPoll)
            if (stopped.get()) {
                pollJobRef.getAndSet(null)?.cancel()
            }
        }

        val request = Request.Builder()
            .url("${requireBaseUrl(baseUrl)}/api/jobs/$safeJobId/events")
            .header("Accept", "text/event-stream")
            .build()

        val factory = EventSources.createFactory(resolvedSseClient())
        val createdEventSource = factory.newEventSource(
            request,
            object : EventSourceListener() {
                override fun onEvent(
                    eventSource: EventSource,
                    id: String?,
                    type: String?,
                    data: String,
                ) {
                    if (stopped.get()) return
                    sawStreamEvent.set(true)
                    val parsed = try {
                        json.decodeFromString<SseJobEvent>(data)
                    } catch (_: Exception) {
                        return
                    }
                    if (parsed.type == "ping" || type == "ping") return
                    val job = parsed.job
                    if (job == null) {
                        startPolling()
                        return
                    }
                    val merged = applyMonotonic(job)
                    trySend(merged)
                    if (merged.state.isTerminal) {
                        finishStream()
                    }
                }

                override fun onFailure(
                    eventSource: EventSource,
                    t: Throwable?,
                    response: Response?,
                ) {
                    if (stopped.get()) return
                    val statusCode = response?.code
                    if (statusCode == 404 || statusCode == 410) {
                        emitTerminalFailure(
                            error = JobError(
                                code = if (statusCode == 410) ErrorCodes.EXPIRED else ErrorCodes.NOT_FOUND,
                                message = "That download has expired.",
                                retryable = false,
                            ),
                            state = JobState.EXPIRED,
                        )
                        return
                    }
                    startPolling()
                }

                override fun onClosed(eventSource: EventSource) {
                    if (!stopped.get() && latestJob.get()?.state?.isTerminal != true) {
                        startPolling()
                    }
                }
            },
        )
        if (stopped.get() || pollingStarted.get()) {
            createdEventSource.cancel()
        } else {
            eventSourceRef.set(createdEventSource)
            if (stopped.get() || pollingStarted.get()) {
                eventSourceRef.getAndSet(null)?.cancel()
            }
        }

        if (!stopped.get() && !pollingStarted.get()) {
            val launchedGrace = launch(ioDispatcher) {
                delay(streamGraceMs)
                if (!sawStreamEvent.get() && !stopped.get()) {
                    startPolling()
                }
            }
            graceJobRef.set(launchedGrace)
            if (stopped.get() || pollingStarted.get()) {
                graceJobRef.getAndSet(null)?.cancel()
            }
        }

        if (!stopped.get()) {
            val launchedDeadline = launch(ioDispatcher) {
                while (isActive && !stopped.get()) {
                    val remaining = durationCapMs - (nowMillis() - observeStartedAtMs)
                    if (remaining <= 0L) {
                        emitTerminalFailure(POLL_TIMEOUT_FAILURE)
                        return@launch
                    }
                    delay(remaining.coerceAtMost(5_000L))
                }
            }
            deadlineJobRef.set(launchedDeadline)
            if (stopped.get()) {
                deadlineJobRef.getAndSet(null)?.cancel()
            }
        }

        awaitClose {
            stopped.set(true)
            eventSourceRef.getAndSet(null)?.cancel()
            graceJobRef.getAndSet(null)?.cancel()
            deadlineJobRef.getAndSet(null)?.cancel()
            pollJobRef.getAndSet(null)?.cancel()
        }
    }.buffer(Channel.UNLIMITED)

    @OptIn(ExperimentalSerializationApi::class)
    private suspend inline fun <reified T> executeJson(
        request: Request,
        crossinline onDecoded: (T) -> Unit = {},
    ): T {
        var attempt = 0
        while (true) {
            currentCoroutineContext().ensureActive()
            val outcome = try {
                withContext(ioDispatcher) {
                    val call = resolvedHttpClient().newCall(request)
                    withCallCancellation(call) {
                        call.awaitResponse().use { res ->
                            val bounded = readBoundedBuffer(res.body)
                            val retryAfter = parseRetryAfterSeconds(res.header("Retry-After"))
                            if (!res.isSuccessful) {
                                val rawBody = bounded.readString(
                                    res.body?.contentType()?.charset(Charsets.UTF_8) ?: Charsets.UTF_8,
                                )
                                val parsedError = try {
                                    json.decodeFromString<ApiErrorBody>(rawBody).error
                                } catch (_: Exception) {
                                    null
                                }
                                val fallbackCode = when (res.code) {
                                    404 -> ErrorCodes.NOT_FOUND
                                    410 -> ErrorCodes.EXPIRED
                                    408, 504 -> ErrorCodes.TIMEOUT
                                    429 -> ErrorCodes.RATE_LIMITED
                                    403 -> ErrorCodes.FORBIDDEN
                                    413 -> ErrorCodes.TOO_LARGE
                                    else -> ErrorCodes.INTERNAL
                                }
                                val error = parsedError ?: JobError(
                                    code = fallbackCode,
                                    message = when (res.code) {
                                        429 -> "Too many requests. Try again in a moment."
                                        404, 410 -> "That download has expired."
                                        408, 504 -> "The request timed out. Try again in a moment."
                                        else -> "Something went wrong on our side (HTTP ${res.code})."
                                    },
                                    retryable = res.code >= 500 || res.code == 429 || res.code == 408,
                                )
                                HttpJsonOutcome.Error(
                                    SeraApiException(
                                        apiError = error,
                                        httpStatus = res.code,
                                        retryAfterSeconds = retryAfter,
                                    ),
                                )
                            } else {
                                try {
                                    val charset = res.body?.contentType()?.charset(Charsets.UTF_8) ?: Charsets.UTF_8
                                    val decoded = if (charset == Charsets.UTF_8) {
                                        json.decodeFromStream<T>(bounded.inputStream())
                                    } else {
                                        json.decodeFromString<T>(bounded.readString(charset))
                                    }
                                    onDecoded(decoded)
                                    HttpJsonOutcome.Success(decoded)
                                } catch (e: Exception) {
                                    if (e is CancellationException) throw e
                                    HttpJsonOutcome.Error(
                                        SeraApiException(
                                            apiError = JobError(
                                                code = ErrorCodes.INTERNAL,
                                                message = "Received an unexpected response from the server.",
                                                retryable = true,
                                            ),
                                            httpStatus = res.code,
                                        ),
                                    )
                                }
                            }
                        }
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (_: ResponseBodyTooLargeException) {
                throw SeraApiException(RESPONSE_TOO_LARGE_FAILURE)
            } catch (e: IOException) {
                currentCoroutineContext().ensureActive()
                if (e.message?.contains("CLEARTEXT", ignoreCase = true) == true) {
                    throw SeraApiException(CLEARTEXT_BLOCKED_FAILURE)
                }
                throw SeraApiException(NETWORK_FAILURE)
            }

            when (outcome) {
                is HttpJsonOutcome.Success -> return outcome.value
                is HttpJsonOutcome.Error -> {
                    val ex = outcome.exception
                    if (ex.httpStatus == 429 && attempt < maxRateLimitRetries) {
                        val waitSeconds = (ex.retryAfterSeconds ?: DEFAULT_RETRY_AFTER_SECONDS)
                            .coerceIn(1L, MAX_AUTO_RETRY_AFTER_SECONDS)
                        attempt += 1
                        sleeper(waitSeconds * 1000L)
                        continue
                    }
                    throw ex
                }
            }
        }
    }

    private sealed interface HttpJsonOutcome<out T> {
        data class Success<T>(val value: T) : HttpJsonOutcome<T>
        data class Error(val exception: SeraApiException) : HttpJsonOutcome<Nothing>
    }

    companion object {
        const val STREAM_GRACE_MS = 2_500L
        const val POLL_INTERVAL_MS = 600L
        const val SSE_IDLE_READ_TIMEOUT_MS = 90_000L
        const val DEFAULT_MAX_CONSECUTIVE_POLL_FAILURES = 12
        const val DEFAULT_MAX_OBSERVE_DURATION_MS = 30L * 60L * 1_000L
        const val DEFAULT_SERVICE_INFO_CACHE_TTL_MS = 60_000L
        const val DEFAULT_RESOLVE_CACHE_TTL_CAP_MS = 120_000L
        private const val DEFAULT_RESOLVE_FALLBACK_TTL_MS = 30_000L
        private const val MAX_RESOLVE_CACHE_ENTRIES = 20
        private const val MAX_SERVICE_INFO_CACHE_ENTRIES = 16
        private const val HTTP_CACHE_MAX_BYTES = 10L * 1024L * 1024L
        private const val MAX_POLL_INTERVAL_MS = 2_000L
        private const val DEFAULT_RATE_LIMIT_RETRIES = 2
        private const val DEFAULT_RETRY_AFTER_SECONDS = 2L
        private const val MAX_AUTO_RETRY_AFTER_SECONDS = 60L
        private const val MAX_RETRY_AFTER_MS = 60_000L
        private const val REMOTE_CANCEL_TIMEOUT_MS = 4_000L
        private val JOB_ID_PATTERN = Regex("^[A-Za-z0-9_-]{1,64}$")

        val INVALID_SERVER_URL = JobError(
            code = ErrorCodes.INVALID_URL,
            message = "Enter a valid http:// or https:// server URL without credentials.",
            hint = "Example: https://sera.example.com",
            retryable = false,
        )

        private val NETWORK_FAILURE = JobError(
            code = ErrorCodes.NETWORK_ERROR,
            message = "We couldn't reach the server.",
            hint = "Check your connection and server URL, then try again.",
            retryable = true,
        )

        private val CLEARTEXT_BLOCKED_FAILURE = JobError(
            code = ErrorCodes.INVALID_URL,
            message = "Cleartext http:// connections to remote servers are blocked.",
            hint = "Use https:// for remote servers (http:// is allowed only for local addresses).",
            retryable = false,
        )

        private val POLL_TIMEOUT_FAILURE = JobError(
            code = ErrorCodes.TIMEOUT,
            message = "The download took too long to finish on the server.",
            hint = "Try again in a moment.",
            retryable = true,
        )

        private val RESPONSE_TOO_LARGE_FAILURE = JobError(
            code = ErrorCodes.INTERNAL,
            message = "Received an unexpectedly large response from the server.",
            retryable = false,
        )

        fun parseRetryAfterSeconds(
            headerValue: String?,
            nowEpochMillis: Long = System.currentTimeMillis(),
        ): Long? {
            val trimmed = headerValue?.trim()?.takeIf { it.isNotEmpty() } ?: return null
            trimmed.toLongOrNull()?.let { seconds ->
                return max(0L, seconds)
            }
            return runCatching {
                val parsed = ZonedDateTime.parse(trimmed, DateTimeFormatter.RFC_1123_DATE_TIME)
                val diffMs = parsed.toInstant().toEpochMilli() - nowEpochMillis
                max(0L, (diffMs + 999L) / 1000L)
            }.getOrNull()
        }

        private fun requireValidJobId(jobId: String): String {
            val trimmed = jobId.trim()
            if (!JOB_ID_PATTERN.matches(trimmed)) {
                throw SeraApiException(
                    JobError(
                        code = ErrorCodes.INVALID_URL,
                        message = "Invalid job identifier.",
                        retryable = false,
                    ),
                )
            }
            return trimmed
        }

        fun defaultHttpClient(cacheDir: File? = null): OkHttpClient {
            val dispatcher = Dispatcher().apply {
                maxRequests = 64
                maxRequestsPerHost = 16
            }
            val builder = OkHttpClient.Builder()
                .dispatcher(dispatcher)
                .connectionPool(ConnectionPool(12, 5, TimeUnit.MINUTES))
                .connectTimeout(15, TimeUnit.SECONDS)
                .readTimeout(60, TimeUnit.SECONDS)
                .writeTimeout(30, TimeUnit.SECONDS)
                .followRedirects(false)
                .followSslRedirects(false)
            if (cacheDir != null) {
                builder.cache(Cache(cacheDir, HTTP_CACHE_MAX_BYTES))
            }
            return builder.build()
        }

        fun parseBaseUrlOrNull(raw: String): String? = ServerUrlValidator.parseBaseUrlOrNull(raw)

        private fun requireBaseUrl(baseUrl: String): String {
            if (baseUrl.isBlank()) return DEFAULT_SERVER_URL
            return parseBaseUrlOrNull(baseUrl) ?: throw SeraApiException(INVALID_SERVER_URL)
        }

        fun normalizeBaseUrl(raw: String): String = ServerUrlValidator.normalizeBaseUrl(raw)

        fun resolveApiPath(baseUrl: String, path: String?): String? =
            ServerUrlValidator.resolveApiPath(baseUrl, path)
    }
}

internal const val MAX_JSON_BODY_BYTES = 4L * 1024L * 1024L

internal class ResponseBodyTooLargeException(message: String) : IOException(message)

internal fun readBoundedBuffer(
    body: ResponseBody?,
    maxBytes: Long = MAX_JSON_BODY_BYTES,
): okio.Buffer {
    val buffer = okio.Buffer()
    if (body == null) return buffer
    val contentLength = body.contentLength()
    if (contentLength > maxBytes) {
        throw ResponseBodyTooLargeException("Response body exceeds maximum allowed size ($maxBytes bytes).")
    }
    val source = body.source()
    var totalRead = 0L
    while (true) {
        val toRead = (maxBytes - totalRead + 1L).coerceAtMost(8_192L)
        val read = source.read(buffer, toRead)
        if (read == -1L) break
        totalRead += read
        if (totalRead > maxBytes) {
            throw ResponseBodyTooLargeException("Response body exceeds maximum allowed size ($maxBytes bytes).")
        }
    }
    return buffer
}

internal fun readBoundedUtf8Body(
    body: ResponseBody?,
    maxBytes: Long = MAX_JSON_BODY_BYTES,
): String {
    if (body == null) return ""
    val buffer = readBoundedBuffer(body, maxBytes)
    val charset = body.contentType()?.charset(Charsets.UTF_8) ?: Charsets.UTF_8
    return buffer.readString(charset)
}
