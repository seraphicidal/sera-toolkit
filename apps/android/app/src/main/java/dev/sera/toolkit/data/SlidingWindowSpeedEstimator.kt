package dev.sera.toolkit.data

internal class SlidingWindowSpeedEstimator(
    private val startAtMs: Long,
    private val windowMs: Long = DEFAULT_WINDOW_MS,
    private val minElapsedMs: Long = DEFAULT_MIN_ELAPSED_MS,
    private val ewmaAlpha: Double = DEFAULT_EWMA_ALPHA,
) {
    private val bucketTimestamps = LongArray(BUCKET_CAPACITY)
    private val bucketBytes = LongArray(BUCKET_CAPACITY)
    private var head = 0
    private var count = 0
    private var windowBytes = 0L
    private var smoothedSpeed: Double? = null

    @Synchronized
    fun record(nowMs: Long, deltaBytes: Long): Double? {
        val clampedNow = nowMs.coerceAtLeast(startAtMs)
        val cutoff = clampedNow - windowMs
        while (count > 0 && bucketTimestamps[head] < cutoff) {
            windowBytes -= bucketBytes[head]
            head = (head + 1) % BUCKET_CAPACITY
            count -= 1
        }
        if (deltaBytes > 0L) {
            if (count > 0) {
                val lastIndex = (head + count - 1) % BUCKET_CAPACITY
                if (clampedNow - bucketTimestamps[lastIndex] < BUCKET_GRANULARITY_MS) {
                    bucketBytes[lastIndex] += deltaBytes
                    windowBytes += deltaBytes
                } else {
                    appendBucket(clampedNow, deltaBytes)
                }
            } else {
                appendBucket(clampedNow, deltaBytes)
            }
        }
        val totalElapsedMs = clampedNow - startAtMs
        if (totalElapsedMs < minElapsedMs) {
            return null
        }
        if (windowBytes <= 0L) {
            smoothedSpeed = 0.0
            return 0.0
        }
        val effectiveSpanMs = totalElapsedMs.coerceAtMost(windowMs).coerceAtLeast(1L)
        val windowSpeed = (windowBytes.toDouble() * 1_000.0) / effectiveSpanMs.toDouble()
        val prev = smoothedSpeed
        val next = if (prev == null || prev <= 0.0) {
            windowSpeed
        } else {
            ewmaAlpha * windowSpeed + (1.0 - ewmaAlpha) * prev
        }
        smoothedSpeed = next
        return next
    }

    private fun appendBucket(timestampMs: Long, bytes: Long) {
        if (count == BUCKET_CAPACITY) {
            windowBytes -= bucketBytes[head]
            head = (head + 1) % BUCKET_CAPACITY
            count -= 1
        }
        val tail = (head + count) % BUCKET_CAPACITY
        bucketTimestamps[tail] = timestampMs
        bucketBytes[tail] = bytes
        count += 1
        windowBytes += bytes
    }

    companion object {
        const val DEFAULT_WINDOW_MS = 2_500L
        const val DEFAULT_MIN_ELAPSED_MS = 250L
        const val DEFAULT_EWMA_ALPHA = 0.45
        private const val BUCKET_GRANULARITY_MS = 50L
        private const val BUCKET_CAPACITY = 64
    }
}
