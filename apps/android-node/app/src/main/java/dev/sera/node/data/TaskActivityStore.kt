package dev.sera.node.data

import android.content.Context
import dev.sera.node.model.RemoteTask
import dev.sera.node.model.SeraJson
import dev.sera.node.model.TaskActivityEntry
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.serialization.encodeToString
import java.io.File
import java.net.URI
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

data class ActivitySyncState(
    val isRefreshing: Boolean = false,
    val lastSyncedAtMs: Long? = null,
    val lastError: String? = null,
    val serverSupported: Boolean = true,
)

class TaskActivityStore(
    private val storageDir: File,
    private val maxEntries: Int = DEFAULT_MAX_ENTRIES,
    private val persistAsync: Boolean = true,
) {
    constructor(context: Context, maxEntries: Int = DEFAULT_MAX_ENTRIES) : this(
        storageDir = context.applicationContext.filesDir,
        maxEntries = maxEntries,
        persistAsync = true,
    )

    private val lock = Any()
    private val ioLock = Any()
    private val ioScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val entriesFile = File(storageDir, "task_activity_history.json")
    private val labelsFile = File(storageDir, "task_ip_labels.json")

    private val entriesMap = LinkedHashMap<String, TaskActivityEntry>()
    private val labelsMap = LinkedHashMap<String, String>()

    private val _entries = MutableStateFlow<List<TaskActivityEntry>>(emptyList())
    val entries: StateFlow<List<TaskActivityEntry>> = _entries.asStateFlow()

    private val _ipLabels = MutableStateFlow<Map<String, String>>(emptyMap())
    val ipLabels: StateFlow<Map<String, String>> = _ipLabels.asStateFlow()

    private val _syncState = MutableStateFlow(ActivitySyncState())
    val syncState: StateFlow<ActivitySyncState> = _syncState.asStateFlow()

    init {
        loadFromDisk()
    }

    fun recordLocalStarted(task: RemoteTask, nodeId: String, nowMs: Long = System.currentTimeMillis()) {
        val entryId = task.activityId?.trim()?.takeIf { it.isNotEmpty() } ?: task.id
        val ip = task.requester?.ip?.trim()?.takeIf { it.isNotEmpty() } ?: "Unknown"
        val incoming = TaskActivityEntry(
            id = entryId,
            kind = task.kind,
            status = STATUS_RUNNING,
            provider = task.providerId,
            targetHost = extractHost(task.url),
            url = task.url.take(512),
            ip = ip,
            place = task.requester?.place?.trim()?.takeIf { it.isNotEmpty() },
            countryCode = normalizeCountryCode(task.requester?.countryCode),
            handledBy = nodeId.trim().takeIf { it.isNotEmpty() },
            createdAt = task.createdAt ?: nowMs,
            updatedAt = nowMs,
        )
        upsertEntries(listOf(incoming))
    }

    fun recordLocalFinished(
        task: RemoteTask,
        nodeId: String,
        status: String,
        durationMs: Long,
        errorCode: String? = null,
        errorMessage: String? = null,
        nowMs: Long = System.currentTimeMillis(),
    ) {
        val entryId = task.activityId?.trim()?.takeIf { it.isNotEmpty() } ?: task.id
        val ip = task.requester?.ip?.trim()?.takeIf { it.isNotEmpty() } ?: "Unknown"
        val incoming = TaskActivityEntry(
            id = entryId,
            kind = task.kind,
            status = status,
            provider = task.providerId,
            targetHost = extractHost(task.url),
            url = task.url.take(512),
            ip = ip,
            place = task.requester?.place?.trim()?.takeIf { it.isNotEmpty() },
            countryCode = normalizeCountryCode(task.requester?.countryCode),
            handledBy = nodeId.trim().takeIf { it.isNotEmpty() },
            errorCode = errorCode?.trim()?.takeIf { it.isNotEmpty() }?.take(64),
            errorMessage = errorMessage?.trim()?.takeIf { it.isNotEmpty() }?.take(500),
            durationMs = durationMs.coerceAtLeast(0L),
            createdAt = task.createdAt ?: (nowMs - durationMs.coerceAtLeast(0L)),
            updatedAt = nowMs,
        )
        upsertEntries(listOf(incoming))
    }

    fun mergeRemoteEntries(remoteEntries: List<TaskActivityEntry>) {
        if (remoteEntries.isEmpty()) return
        upsertEntries(remoteEntries)
    }

    fun updateSyncState(transform: (ActivitySyncState) -> ActivitySyncState) {
        _syncState.update(transform)
    }

    fun setIpLabel(rawIp: String, rawLabel: String?) {
        val ip = rawIp.trim()
        if (ip.isEmpty()) return
        val cleanLabel = rawLabel?.trim()?.take(64).orEmpty()
        val snapshot = synchronized(lock) {
            if (cleanLabel.isEmpty()) {
                labelsMap.remove(ip)
            } else {
                labelsMap[ip] = cleanLabel
            }
            LinkedHashMap(labelsMap)
        }
        _ipLabels.value = snapshot
        scheduleWriteLabels(snapshot)
    }

    fun clearAll() {
        synchronized(lock) {
            entriesMap.clear()
        }
        _entries.value = emptyList()
        scheduleWriteEntries(emptyList())
    }

    private fun upsertEntries(incomingList: List<TaskActivityEntry>) {
        val snapshot = synchronized(lock) {
            for (incoming in incomingList) {
                val existing = entriesMap[incoming.id]
                val merged = if (existing == null) incoming else mergeEntries(existing, incoming)
                entriesMap[merged.id] = merged
            }
            val ordered = entriesMap.values
                .sortedWith(compareByDescending<TaskActivityEntry> { it.createdAt }.thenByDescending { it.updatedAt })
                .take(maxEntries)
            entriesMap.clear()
            for (item in ordered) {
                entriesMap[item.id] = item
            }
            ordered
        }
        _entries.value = snapshot
        scheduleWriteEntries(snapshot)
    }

    private fun loadFromDisk() {
        runCatching {
            if (entriesFile.isFile) {
                val raw = entriesFile.readText()
                val loaded = SeraJson.decodeFromString<List<TaskActivityEntry>>(raw)
                val ordered = loaded
                    .sortedWith(compareByDescending<TaskActivityEntry> { it.createdAt }.thenByDescending { it.updatedAt })
                    .take(maxEntries)
                synchronized(lock) {
                    entriesMap.clear()
                    for (item in ordered) {
                        entriesMap[item.id] = item
                    }
                }
                _entries.value = ordered
            }
        }
        runCatching {
            if (labelsFile.isFile) {
                val raw = labelsFile.readText()
                val loaded = SeraJson.decodeFromString<Map<String, String>>(raw)
                val clean = LinkedHashMap<String, String>()
                for ((k, v) in loaded) {
                    val key = k.trim()
                    val value = v.trim().take(64)
                    if (key.isNotEmpty() && value.isNotEmpty()) {
                        clean[key] = value
                    }
                }
                synchronized(lock) {
                    labelsMap.clear()
                    labelsMap.putAll(clean)
                }
                _ipLabels.value = LinkedHashMap(clean)
            }
        }
    }

    private fun scheduleWriteEntries(snapshot: List<TaskActivityEntry>) {
        val writeBlock = {
            synchronized(ioLock) {
                runCatching {
                    storageDir.mkdirs()
                    val temp = File(storageDir, "${entriesFile.name}.tmp")
                    temp.writeText(SeraJson.encodeToString(snapshot))
                    if (!temp.renameTo(entriesFile)) {
                        entriesFile.writeText(temp.readText())
                        temp.delete()
                    }
                }
            }
        }
        if (persistAsync) {
            ioScope.launch { writeBlock() }
        } else {
            writeBlock()
        }
    }

    private fun scheduleWriteLabels(snapshot: Map<String, String>) {
        val writeBlock = {
            synchronized(ioLock) {
                runCatching {
                    storageDir.mkdirs()
                    val temp = File(storageDir, "${labelsFile.name}.tmp")
                    temp.writeText(SeraJson.encodeToString(snapshot))
                    if (!temp.renameTo(labelsFile)) {
                        labelsFile.writeText(temp.readText())
                        temp.delete()
                    }
                }
            }
        }
        if (persistAsync) {
            ioScope.launch { writeBlock() }
        } else {
            writeBlock()
        }
    }

    companion object {
        const val DEFAULT_MAX_ENTRIES = 250
        const val STATUS_RUNNING = "running"
        const val STATUS_SUCCEEDED = "succeeded"
        const val STATUS_FAILED = "failed"
        const val STATUS_CANCELLED = "cancelled"

        private val TERMINAL_STATUSES = setOf(STATUS_SUCCEEDED, STATUS_FAILED, STATUS_CANCELLED)
        private val EXPORT_TIME_FORMATTER: DateTimeFormatter =
            DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss", Locale.US)

        fun normalizeCountryCode(raw: String?): String? {
            val code = raw?.trim()?.uppercase(Locale.US) ?: return null
            if (code.length != 2 || !code.all { it in 'A'..'Z' }) return null
            if (code == "XX" || code == "T1" || code == "ZZ") return null
            return code
        }

        fun countryCodeToFlag(countryCode: String?): String? {
            val code = normalizeCountryCode(countryCode) ?: return null
            val first = Character.toChars(0x1F1E6 + (code[0].code - 'A'.code))
            val second = Character.toChars(0x1F1E6 + (code[1].code - 'A'.code))
            return String(first) + String(second)
        }

        fun formatOriginSummary(
            ip: String?,
            place: String?,
            countryCode: String?,
            ipLabels: Map<String, String> = emptyMap(),
        ): String? {
            val cleanIp = ip?.trim()?.takeIf { it.isNotEmpty() && !it.equals("unknown", ignoreCase = true) }
            val cleanPlace = place?.trim()?.takeIf { it.isNotEmpty() }
            val flag = countryCodeToFlag(countryCode)
            val label = cleanIp?.let { ipLabels[it] }?.trim()?.takeIf { it.isNotEmpty() }
            val placeText = when {
                flag != null && cleanPlace != null -> "$flag $cleanPlace"
                cleanPlace != null -> cleanPlace
                flag != null -> flag
                else -> null
            }
            return when {
                label != null && placeText != null -> "$label • $placeText ($cleanIp)"
                label != null -> "$label ($cleanIp)"
                placeText != null && cleanIp != null -> "$placeText ($cleanIp)"
                placeText != null -> placeText
                cleanIp != null -> cleanIp
                else -> null
            }
        }

        fun extractHost(rawUrl: String?): String? {
            if (rawUrl.isNullOrBlank()) return null
            return runCatching {
                URI(rawUrl).host?.lowercase(Locale.US)?.takeIf { it.isNotBlank() }
            }.getOrNull()
        }

        fun mergeEntries(existing: TaskActivityEntry, incoming: TaskActivityEntry): TaskActivityEntry {
            val incomingWinsStatus = when {
                existing.status !in TERMINAL_STATUSES && incoming.status in TERMINAL_STATUSES -> true
                existing.status in TERMINAL_STATUSES && incoming.status !in TERMINAL_STATUSES -> false
                else -> incoming.updatedAt >= existing.updatedAt
            }
            val nextStatus = if (incomingWinsStatus) incoming.status else existing.status
            val preferredIp = when {
                incoming.ip.isNotBlank() && !incoming.ip.equals("unknown", ignoreCase = true) -> incoming.ip
                else -> existing.ip
            }
            val preferredPlace = when {
                !incoming.place.isNullOrBlank() &&
                    (existing.place.isNullOrBlank() ||
                        incoming.place.contains(',') ||
                        !existing.place.contains(',')) -> incoming.place
                else -> existing.place ?: incoming.place
            }
            return TaskActivityEntry(
                id = existing.id,
                kind = incoming.kind.ifBlank { existing.kind },
                status = nextStatus,
                provider = if (incoming.provider != "other" && incoming.provider.isNotBlank()) {
                    incoming.provider
                } else {
                    existing.provider.ifBlank { incoming.provider }
                },
                targetHost = incoming.targetHost ?: existing.targetHost,
                url = incoming.url ?: existing.url,
                ip = preferredIp,
                place = preferredPlace,
                countryCode = incoming.countryCode ?: existing.countryCode,
                handledBy = incoming.handledBy ?: existing.handledBy,
                errorCode = if (nextStatus == STATUS_SUCCEEDED) {
                    null
                } else {
                    incoming.errorCode ?: existing.errorCode
                },
                errorMessage = if (nextStatus == STATUS_SUCCEEDED) {
                    null
                } else {
                    incoming.errorMessage ?: existing.errorMessage
                },
                durationMs = incoming.durationMs ?: existing.durationMs,
                createdAt = minOf(existing.createdAt, incoming.createdAt),
                updatedAt = maxOf(existing.updatedAt, incoming.updatedAt),
            )
        }

        fun exportText(
            entries: List<TaskActivityEntry>,
            labels: Map<String, String> = emptyMap(),
        ): String {
            val zone = ZoneId.systemDefault()
            return entries.joinToString("\n") { entry ->
                val ts = Instant.ofEpochMilli(entry.createdAt).atZone(zone).format(EXPORT_TIME_FORMATTER)
                val origin = formatOriginSummary(entry.ip, entry.place, entry.countryCode, labels) ?: entry.ip
                val handler = entry.handledBy?.let { " via $it" }.orEmpty()
                val host = entry.targetHost?.let { " [$it]" }.orEmpty()
                val error = if (entry.status == STATUS_FAILED) {
                    val parts = listOfNotNull(entry.errorCode, entry.errorMessage)
                    if (parts.isNotEmpty()) " — ${parts.joinToString(": ")}" else ""
                } else {
                    ""
                }
                "[$ts] [${entry.status.uppercase(Locale.US)}] ${entry.kind}/${entry.provider}$host from $origin$handler$error"
            }
        }
    }
}
