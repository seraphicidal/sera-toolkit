package dev.sera.toolkit.domain

import kotlinx.serialization.Serializable
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap

@Serializable
data class HistoryEntry(
    val jobId: String,
    val title: String,
    val source: String,
    val url: String,
    val filename: String,
    val downloadPath: String,
    val savedAt: String,
    val expiresAt: String,
    val localUri: String? = null,
    val mimeType: String? = null,
    val sizeBytes: Long? = null,
    val fileCount: Int? = null,
)

object HistoryModel {
    const val HISTORY_LIMIT = 50

    private val shortDateFormatters = ConcurrentHashMap<Pair<Locale, ZoneId>, DateTimeFormatter>()

    private fun shortDateFormatter(): DateTimeFormatter {
        val key = Locale.getDefault() to ZoneId.systemDefault()
        return shortDateFormatters.computeIfAbsent(key) { (locale, zone) ->
            DateTimeFormatter.ofPattern("MMM d", locale).withZone(zone)
        }
    }

    fun addEntry(entries: List<HistoryEntry>, entry: HistoryEntry): List<HistoryEntry> {
        return (listOf(entry) + entries.filterNot { it.jobId == entry.jobId }).take(HISTORY_LIMIT)
    }

    fun removeEntry(entries: List<HistoryEntry>, jobId: String): List<HistoryEntry> {
        return entries.filterNot { it.jobId == jobId }
    }

    fun attachLocalUri(
        entries: List<HistoryEntry>,
        jobId: String,
        localUri: String,
        mimeType: String? = null,
    ): List<HistoryEntry> {
        return entries.map { entry ->
            if (entry.jobId == jobId) {
                entry.copy(localUri = localUri, mimeType = mimeType ?: entry.mimeType)
            } else {
                entry
            }
        }
    }

    fun timeAgo(iso: String, nowMillis: Long = System.currentTimeMillis()): String {
        val then = try {
            Instant.parse(iso).toEpochMilli()
        } catch (_: Exception) {
            return ""
        }
        val minutes = (nowMillis - then) / 60_000L
        if (minutes < 1L) return "just now"
        if (minutes < 60L) return "$minutes min ago"
        val hours = minutes / 60L
        if (hours < 24L) return "$hours h ago"
        if (hours < 48L) return "yesterday"
        return shortDateFormatter().format(Instant.ofEpochMilli(then))
    }
}
