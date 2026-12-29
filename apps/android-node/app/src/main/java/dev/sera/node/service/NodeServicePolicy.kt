package dev.sera.node.service

import dev.sera.node.data.ApiStatusException
import dev.sera.node.data.FatalAuthException
import dev.sera.node.data.NonRetryableUploadException
import dev.sera.node.data.TaskCancelledException
import dev.sera.node.data.UploadOffsetMismatchException
import dev.sera.node.model.NetworkState
import dev.sera.node.model.NetworkTransport
import kotlinx.coroutines.CancellationException
import java.io.IOException
import kotlin.math.max
import kotlin.math.min

object NodeServicePolicy {
    const val IDLE_SLEEP_THRESHOLD_MS = 5_000L
    const val IDLE_SLEEP_MS = 2_000L
    const val SHORT_IDLE_BASE_MS = 250L
    const val SHORT_IDLE_MAX_MS = 2_000L
    const val BASE_ERROR_BACKOFF_MS = 5_000L
    const val MAX_ERROR_BACKOFF_MS = 60_000L
    const val AUTH_BACKOFF_MS = 30_000L
    const val MAX_AUTH_FAILURES = 3
    const val PROGRESS_HEARTBEAT_MS = 2_000L
    const val PROGRESS_THROTTLE_MS = 1_000L
    const val PROGRESS_PER_TASK_BUDGET_MS = 250L
    const val PROGRESS_429_BASE_BACKOFF_MS = 2_000L
    const val PROGRESS_429_MAX_BACKOFF_MS = 15_000L
    const val MAX_UPLOAD_RETRIES = 4
    const val WIFI_UPLOAD_CONCURRENCY = 4
    const val CELLULAR_UPLOAD_CONCURRENCY = 3

    fun uploadConcurrencyFor(networkState: NetworkState): Int =
        if (networkState.transport == NetworkTransport.CELLULAR || networkState.isMetered) {
            CELLULAR_UPLOAD_CONCURRENCY
        } else {
            WIFI_UPLOAD_CONCURRENCY
        }

    fun effectiveProgressThrottleMs(activeTaskCount: Int): Long {
        val scaled = activeTaskCount.coerceAtLeast(1).toLong() * PROGRESS_PER_TASK_BUDGET_MS
        return max(PROGRESS_THROTTLE_MS, scaled)
    }

    fun computeProgressRateLimitBackoffMs(
        previousBackoffMs: Long,
        retryAfterSeconds: Long? = null,
    ): Long {
        if (retryAfterSeconds != null && retryAfterSeconds > 0L) {
            return (retryAfterSeconds * 1_000L).coerceIn(PROGRESS_429_BASE_BACKOFF_MS, PROGRESS_429_MAX_BACKOFF_MS)
        }
        val next = if (previousBackoffMs <= 0L) PROGRESS_429_BASE_BACKOFF_MS else previousBackoffMs * 2L
        return min(next, PROGRESS_429_MAX_BACKOFF_MS)
    }

    fun shouldStopOnStickyRestart(serviceEnabled: Boolean): Boolean = !serviceEnabled

    fun buildNodeFeatures(
        instagramSessionId: String?,
        instagramEnabled: Boolean = true,
    ): List<String> {
        val features = mutableListOf("trim", "subtitles", "items")
        if (instagramEnabled && !instagramSessionId.isNullOrBlank()) {
            features += "instagram-session"
        }
        return features
    }

    fun shouldIdleSleepMs(elapsedMs: Long): Long {
        return if (elapsedMs < IDLE_SLEEP_THRESHOLD_MS) IDLE_SLEEP_MS else 0L
    }

    fun computeShortIdleBackoffMs(elapsedMs: Long, consecutiveShortPolls: Int): Long {
        if (elapsedMs >= IDLE_SLEEP_THRESHOLD_MS) return 0L
        val attempt = consecutiveShortPolls.coerceAtLeast(1)
        val shift = min(attempt - 1, 6)
        return min(SHORT_IDLE_BASE_MS * (1L shl shift), SHORT_IDLE_MAX_MS)
    }

    fun computeRetryBackoffMs(
        consecutiveErrors: Int,
        baseMs: Long = BASE_ERROR_BACKOFF_MS,
        maxMs: Long = MAX_ERROR_BACKOFF_MS,
    ): Long {
        if (consecutiveErrors <= 1) return baseMs
        val shift = min(consecutiveErrors - 1, 10)
        val multiplied = baseMs * (1L shl shift)
        return min(multiplied, maxMs)
    }

    fun computeClaimRetryBackoffMs(
        consecutiveErrors: Int,
        retryAfterSeconds: Long? = null,
        baseMs: Long = BASE_ERROR_BACKOFF_MS,
        maxMs: Long = MAX_ERROR_BACKOFF_MS,
    ): Long {
        if (retryAfterSeconds != null && retryAfterSeconds > 0L) {
            return (retryAfterSeconds * 1_000L).coerceIn(1_000L, maxMs)
        }
        return computeRetryBackoffMs(consecutiveErrors, baseMs, maxMs)
    }

    fun resolveResumeUploadOffset(
        exists: Boolean,
        sizeBytes: Long,
        fileSize: Long,
    ): Long = if (exists && sizeBytes in 1L..fileSize) sizeBytes else 0L

    fun isIntentionalClaimCancel(
        cancelledIntentionally: Boolean,
        error: Throwable,
    ): Boolean = cancelledIntentionally &&
        error is IOException &&
        error !is FatalAuthException &&
        error !is ApiStatusException &&
        error !is TaskCancelledException &&
        error !is NonRetryableUploadException &&
        error !is UploadOffsetMismatchException

    fun isRetryableFinalizeFailure(error: Throwable): Boolean {
        return when (error) {
            is CancellationException -> false
            is TaskCancelledException -> false
            is FatalAuthException -> false
            is NonRetryableUploadException -> false
            is ApiStatusException -> error.statusCode >= 500 || error.statusCode == 429
            is IOException -> true
            else -> false
        }
    }

    fun isRetryableUploadFailure(error: Throwable): Boolean {
        return when (error) {
            is CancellationException -> false
            is TaskCancelledException -> false
            is FatalAuthException -> false
            is NonRetryableUploadException -> false
            is UploadOffsetMismatchException -> true
            is ApiStatusException -> error.statusCode >= 500 ||
                error.statusCode == 408 ||
                error.statusCode == 409 ||
                error.statusCode == 429
            is IOException -> true
            else -> false
        }
    }

    fun evaluateBlockingCondition(
        isConfigured: Boolean,
        isPaused: Boolean,
        networkState: NetworkState,
        allowWifi: Boolean,
        allowCellular: Boolean,
        onlyWhileCharging: Boolean,
        isCharging: Boolean,
    ): NodeServiceState? {
        if (!isConfigured) return NodeServiceState.UNCONFIGURED
        if (isPaused) return NodeServiceState.PAUSED
        if (onlyWhileCharging && !isCharging) return NodeServiceState.WAITING_CHARGING
        if (!networkState.isAllowed(allowWifi, allowCellular)) return NodeServiceState.WAITING_NETWORK
        return null
    }
}
