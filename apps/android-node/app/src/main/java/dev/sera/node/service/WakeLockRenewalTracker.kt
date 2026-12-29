package dev.sera.node.service

import java.util.concurrent.atomic.AtomicLong

internal class WakeLockRenewalTracker(
    private val renewIntervalMs: Long = NodeForegroundService.WAKE_LOCK_RENEW_INTERVAL_MS,
) {
    private val lastRenewAtMs = AtomicLong(0L)

    fun shouldRenew(hasActiveTasks: Boolean, nowMs: Long): Boolean {
        if (!hasActiveTasks) return false
        val last = lastRenewAtMs.get()
        return last <= 0L || nowMs - last >= renewIntervalMs
    }

    fun recordSynced(hasActiveTasks: Boolean, nowMs: Long) {
        if (hasActiveTasks) {
            lastRenewAtMs.set(nowMs)
        } else {
            lastRenewAtMs.set(0L)
        }
    }

    fun reset() {
        lastRenewAtMs.set(0L)
    }
}
