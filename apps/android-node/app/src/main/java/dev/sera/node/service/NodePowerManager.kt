package dev.sera.node.service

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.wifi.WifiManager
import android.os.BatteryManager
import android.os.Build
import android.os.PowerManager
import dev.sera.node.model.NetworkState
import dev.sera.node.model.NetworkTransport
import java.util.concurrent.atomic.AtomicBoolean

internal class NodePowerManager(
    private val context: Context,
    private val onChargingChanged: (Boolean) -> Unit,
    private val onPowerBroadcast: () -> Unit,
) {
    private val chargingState = AtomicBoolean(false)
    private val wakeLockRenewalTracker = WakeLockRenewalTracker()
    private val powerLock = Any()
    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null
    private var batteryReceiverRegistered = false

    private val batteryReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            refreshChargingState(intent)
            onPowerBroadcast()
        }
    }

    val isCharging: Boolean
        get() = chargingState.get()

    fun registerBatteryObserver() {
        val filter = IntentFilter().apply {
            addAction(Intent.ACTION_BATTERY_CHANGED)
            addAction(Intent.ACTION_POWER_CONNECTED)
            addAction(Intent.ACTION_POWER_DISCONNECTED)
        }
        val sticky = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            context.registerReceiver(batteryReceiver, filter, Context.RECEIVER_NOT_EXPORTED)
        } else {
            context.registerReceiver(batteryReceiver, filter)
        }
        batteryReceiverRegistered = true
        refreshChargingState(sticky)
    }

    fun unregisterBatteryObserver() {
        if (batteryReceiverRegistered) {
            runCatching { context.unregisterReceiver(batteryReceiver) }
            batteryReceiverRegistered = false
        }
    }

    fun shouldRenewWakeLock(hasActiveWork: Boolean, nowMs: Long): Boolean =
        wakeLockRenewalTracker.shouldRenew(hasActiveWork, nowMs)

    fun syncPowerLocks(hasActiveWork: Boolean, networkState: NetworkState) {
        val needWifiLock = hasActiveWork && networkState.isConnected && networkState.transport == NetworkTransport.WIFI
        val nowMs = System.currentTimeMillis()
        synchronized(powerLock) {
            if (hasActiveWork) {
                acquireOrRenewWakeLockLocked()
            } else {
                releaseWakeLockLocked()
            }
            if (needWifiLock) {
                acquireWifiLockLocked()
            } else {
                releaseWifiLockLocked()
            }
            wakeLockRenewalTracker.recordSynced(hasActiveWork, nowMs)
        }
    }

    fun releaseAllPowerLocks() {
        synchronized(powerLock) {
            releaseWifiLockLocked()
            releaseWakeLockLocked()
            wakeLockRenewalTracker.reset()
        }
    }

    private fun refreshChargingState(intent: Intent?) {
        val batteryManager = context.getSystemService(Context.BATTERY_SERVICE) as BatteryManager
        val status = intent?.getIntExtra(BatteryManager.EXTRA_STATUS, -1) ?: -1
        val plugged = intent?.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0) ?: 0
        val chargingNow = batteryManager.isCharging ||
            status == BatteryManager.BATTERY_STATUS_CHARGING ||
            plugged != 0
        chargingState.set(chargingNow)
        onChargingChanged(chargingNow)
    }

    private fun acquireOrRenewWakeLockLocked() {
        val lock = wakeLock ?: run {
            val powerManager = context.getSystemService(Context.POWER_SERVICE) as PowerManager
            powerManager.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "sera-node:worker").apply {
                setReferenceCounted(false)
            }.also { wakeLock = it }
        }
        runCatching { lock.acquire(WAKE_LOCK_TIMEOUT_MS) }
    }

    private fun releaseWakeLockLocked() {
        runCatching {
            if (wakeLock?.isHeld == true) {
                wakeLock?.release()
            }
        }
        wakeLock = null
    }

    private fun acquireWifiLockLocked() {
        val lock = wifiLock ?: run {
            val wifiManager = context.applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
            val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                WifiManager.WIFI_MODE_FULL_LOW_LATENCY
            } else {
                @Suppress("DEPRECATION")
                WifiManager.WIFI_MODE_FULL_HIGH_PERF
            }
            wifiManager.createWifiLock(mode, "sera-node:wifi").apply {
                setReferenceCounted(false)
            }.also { wifiLock = it }
        }
        if (!lock.isHeld) {
            runCatching { lock.acquire() }
        }
    }

    private fun releaseWifiLockLocked() {
        runCatching {
            if (wifiLock?.isHeld == true) {
                wifiLock?.release()
            }
        }
        wifiLock = null
    }

    private companion object {
        private const val WAKE_LOCK_TIMEOUT_MS = 30L * 60L * 1000L
    }
}
