package dev.sera.node.service

internal class DisconnectDrainController {
    private val lock = Any()
    private var connected = false
    private var pendingDisconnect = false
    private val activeTaskIds = LinkedHashSet<String>()

    fun markConnected() {
        synchronized(lock) {
            connected = true
            pendingDisconnect = false
        }
    }

    fun cancelDeferredDisconnect() {
        synchronized(lock) {
            pendingDisconnect = false
        }
    }

    fun onTaskStarted(taskId: String) {
        synchronized(lock) {
            activeTaskIds.add(taskId)
        }
    }

    fun shouldDisconnectNowOnPauseOrBlock(): Boolean = synchronized(lock) {
        if (!connected) {
            pendingDisconnect = false
            false
        } else if (activeTaskIds.isEmpty()) {
            pendingDisconnect = false
            connected = false
            true
        } else {
            pendingDisconnect = true
            false
        }
    }

    fun shouldDisconnectNowOnStop(): Boolean = synchronized(lock) {
        pendingDisconnect = false
        if (connected) {
            connected = false
            true
        } else {
            false
        }
    }

    fun onTaskFinished(taskId: String): Boolean = synchronized(lock) {
        activeTaskIds.remove(taskId)
        if (activeTaskIds.isEmpty() && pendingDisconnect && connected) {
            pendingDisconnect = false
            connected = false
            true
        } else {
            false
        }
    }

    fun hasPendingDisconnect(): Boolean = synchronized(lock) { pendingDisconnect }

    fun isConnected(): Boolean = synchronized(lock) { connected }

    fun markDisconnectedIfIdle() {
        synchronized(lock) {
            if (activeTaskIds.isEmpty()) {
                connected = false
                pendingDisconnect = false
            }
        }
    }

    fun reset() {
        synchronized(lock) {
            connected = false
            pendingDisconnect = false
            activeTaskIds.clear()
        }
    }
}
