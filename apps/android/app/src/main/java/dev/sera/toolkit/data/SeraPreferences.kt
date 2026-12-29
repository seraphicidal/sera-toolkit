package dev.sera.toolkit.data

import android.content.Context
import androidx.datastore.core.DataStore
import androidx.datastore.core.handlers.ReplaceFileCorruptionHandler
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.booleanPreferencesKey
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.emptyPreferences
import androidx.datastore.preferences.core.longPreferencesKey
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import dev.sera.toolkit.BuildConfig
import dev.sera.toolkit.domain.HistoryEntry
import dev.sera.toolkit.domain.HistoryModel
import dev.sera.toolkit.model.MediaKind
import dev.sera.toolkit.model.SeraJson
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.map
import kotlinx.serialization.encodeToString

enum class ThemePreference(val storageValue: String, val label: String) {
    LIGHT("light", "Light"),
    SYSTEM("system", "System"),
    DARK("dark", "Dark");

    companion object {
        fun fromStorage(raw: String?): ThemePreference {
            return entries.firstOrNull { it.storageValue == raw } ?: SYSTEM
        }
    }
}

data class UserSettings(
    val serverUrl: String = DEFAULT_SERVER_URL,
    val themePreference: ThemePreference = ThemePreference.SYSTEM,
    val preferredKind: MediaKind? = null,
    val quickDownload: Boolean = false,
    val wifiOnly: Boolean = false,
    val notificationsPrompted: Boolean = false,
    val lastUpdateCheckAtMs: Long = 0L,
)

private val Context.seraDataStore: DataStore<Preferences> by preferencesDataStore(
    name = "sera_prefs",
    corruptionHandler = ReplaceFileCorruptionHandler { emptyPreferences() },
)

val DEFAULT_SERVER_URL: String
    get() = BuildConfig.DEFAULT_SERVER_URL

class SeraPreferences(private val context: Context) {
    private val json = SeraJson

    private object Keys {
        val SERVER_URL = stringPreferencesKey("sera_server_url")
        val THEME = stringPreferencesKey("sera_theme")
        val PREFERRED_KIND = stringPreferencesKey("sera_preferred_kind")
        val QUICK_DOWNLOAD = booleanPreferencesKey("sera_quick_download")
        val WIFI_ONLY = booleanPreferencesKey("sera_wifi_only")
        val NOTIFICATIONS_PROMPTED = booleanPreferencesKey("sera_notifications_prompted")
        val LAST_UPDATE_CHECK_AT_MS = longPreferencesKey("sera_last_update_check_at_ms")
        val HISTORY = stringPreferencesKey("sera_history")
        val DOWNLOAD_TASKS = stringPreferencesKey("sera_download_tasks")
    }

    val settings: Flow<UserSettings> = context.seraDataStore.data.map { prefs ->
        val rawUrl = prefs[Keys.SERVER_URL]?.trim()
        val serverUrl = if (!rawUrl.isNullOrEmpty()) {
            SeraApiClient.parseBaseUrlOrNull(rawUrl) ?: DEFAULT_SERVER_URL
        } else {
            DEFAULT_SERVER_URL
        }
        val theme = ThemePreference.fromStorage(prefs[Keys.THEME])
        val kind = when (prefs[Keys.PREFERRED_KIND]) {
            "video" -> MediaKind.VIDEO
            "audio" -> MediaKind.AUDIO
            "image" -> MediaKind.IMAGE
            "gif" -> MediaKind.GIF
            "file" -> MediaKind.FILE
            else -> null
        }
        val quickDownload = prefs[Keys.QUICK_DOWNLOAD] ?: false
        val wifiOnly = prefs[Keys.WIFI_ONLY] ?: false
        val notificationsPrompted = prefs[Keys.NOTIFICATIONS_PROMPTED] ?: false
        val lastUpdateCheckAtMs = prefs[Keys.LAST_UPDATE_CHECK_AT_MS] ?: 0L
        UserSettings(
            serverUrl = serverUrl,
            themePreference = theme,
            preferredKind = kind,
            quickDownload = quickDownload,
            wifiOnly = wifiOnly,
            notificationsPrompted = notificationsPrompted,
            lastUpdateCheckAtMs = lastUpdateCheckAtMs,
        )
    }.distinctUntilChanged()

    val history: Flow<List<HistoryEntry>> = context.seraDataStore.data
        .map { prefs -> prefs[Keys.HISTORY] }
        .distinctUntilChanged()
        .map { raw ->
            if (raw == null) return@map emptyList()
            try {
                json.decodeFromString<List<HistoryEntry>>(raw).take(HistoryModel.HISTORY_LIMIT)
            } catch (_: Exception) {
                emptyList()
            }
        }
        .flowOn(Dispatchers.Default)

    val downloadTasks: Flow<List<DownloadTaskRecord>> = context.seraDataStore.data
        .map { prefs -> prefs[Keys.DOWNLOAD_TASKS] }
        .distinctUntilChanged()
        .map { raw -> decodeTasks(raw) }
        .flowOn(Dispatchers.Default)

    suspend fun currentSettings(): UserSettings = settings.first()

    suspend fun setServerUrl(url: String) {
        val trimmed = url.trim()
        if (trimmed.isEmpty()) {
            resetServerUrl()
            return
        }
        val normalized = SeraApiClient.parseBaseUrlOrNull(trimmed)
            ?: throw IllegalArgumentException("Invalid server URL.")
        context.seraDataStore.edit { prefs ->
            prefs[Keys.SERVER_URL] = normalized
        }
    }

    suspend fun resetServerUrl() {
        context.seraDataStore.edit { prefs ->
            prefs.remove(Keys.SERVER_URL)
        }
    }

    suspend fun setThemePreference(preference: ThemePreference) {
        context.seraDataStore.edit { prefs ->
            prefs[Keys.THEME] = preference.storageValue
        }
    }

    suspend fun setPreferredKind(kind: MediaKind?) {
        val value = when (kind) {
            MediaKind.VIDEO -> "video"
            MediaKind.AUDIO -> "audio"
            MediaKind.IMAGE -> "image"
            MediaKind.GIF -> "gif"
            MediaKind.FILE -> "file"
            MediaKind.UNKNOWN, null -> null
        }
        context.seraDataStore.edit { prefs ->
            if (value == null) {
                prefs.remove(Keys.PREFERRED_KIND)
            } else {
                prefs[Keys.PREFERRED_KIND] = value
            }
        }
    }

    suspend fun setQuickDownload(enabled: Boolean) {
        context.seraDataStore.edit { prefs ->
            prefs[Keys.QUICK_DOWNLOAD] = enabled
        }
    }

    suspend fun setWifiOnly(enabled: Boolean) {
        context.seraDataStore.edit { prefs ->
            prefs[Keys.WIFI_ONLY] = enabled
        }
    }

    suspend fun setNotificationsPrompted(prompted: Boolean) {
        context.seraDataStore.edit { prefs ->
            prefs[Keys.NOTIFICATIONS_PROMPTED] = prompted
        }
    }

    suspend fun setLastUpdateCheckAtMs(epochMs: Long) {
        context.seraDataStore.edit { prefs ->
            prefs[Keys.LAST_UPDATE_CHECK_AT_MS] = epochMs
        }
    }

    suspend fun addHistoryEntry(entry: HistoryEntry) {
        context.seraDataStore.edit { prefs ->
            val current = decodeHistory(prefs[Keys.HISTORY])
            val next = HistoryModel.addEntry(current, entry)
            prefs[Keys.HISTORY] = json.encodeToString(next)
        }
    }

    suspend fun removeHistoryEntry(jobId: String) {
        context.seraDataStore.edit { prefs ->
            val current = decodeHistory(prefs[Keys.HISTORY])
            val next = HistoryModel.removeEntry(current, jobId)
            prefs[Keys.HISTORY] = json.encodeToString(next)
        }
    }

    suspend fun clearHistory() {
        context.seraDataStore.edit { prefs ->
            prefs.remove(Keys.HISTORY)
        }
    }

    suspend fun updateDownloadTasks(transform: (List<DownloadTaskRecord>) -> List<DownloadTaskRecord>) {
        context.seraDataStore.edit { prefs ->
            val current = decodeTasks(prefs[Keys.DOWNLOAD_TASKS])
            val updated = capDownloadTasks(transform(current))
            if (updated == current) return@edit
            prefs[Keys.DOWNLOAD_TASKS] = json.encodeToString(updated)
        }
    }

    suspend fun completeTaskWithHistory(taskId: String, entry: HistoryEntry) {
        context.seraDataStore.edit { prefs ->
            val currentHistory = decodeHistory(prefs[Keys.HISTORY])
            val nextHistory = HistoryModel.addEntry(currentHistory, entry)
            prefs[Keys.HISTORY] = json.encodeToString(nextHistory)

            val currentTasks = decodeTasks(prefs[Keys.DOWNLOAD_TASKS])
            val nextTasks = capDownloadTasks(currentTasks.filterNot { it.id == taskId })
            prefs[Keys.DOWNLOAD_TASKS] = json.encodeToString(nextTasks)
        }
    }

    suspend fun currentDownloadTasks(): List<DownloadTaskRecord> = downloadTasks.first()

    private fun decodeHistory(raw: String?): List<HistoryEntry> {
        if (raw.isNullOrBlank()) return emptyList()
        return try {
            json.decodeFromString<List<HistoryEntry>>(raw)
        } catch (_: Exception) {
            emptyList()
        }
    }

    private fun decodeTasks(raw: String?): List<DownloadTaskRecord> {
        if (raw.isNullOrBlank()) return emptyList()
        return try {
            json.decodeFromString<List<DownloadTaskRecord>>(raw)
        } catch (_: Exception) {
            emptyList()
        }
    }

    companion object {
        internal const val MAX_TRACKED_TASKS = 100

        internal fun capDownloadTasks(
            tasks: List<DownloadTaskRecord>,
            maxTracked: Int = MAX_TRACKED_TASKS,
        ): List<DownloadTaskRecord> {
            if (tasks.size <= maxTracked) return tasks
            val activeCount = tasks.count {
                it.status == DownloadTaskStatus.RUNNING || it.status == DownloadTaskStatus.QUEUED
            }
            var remainingTerminalBudget = (maxTracked - activeCount).coerceAtLeast(0)
            return tasks.filter { task ->
                val isActive = task.status == DownloadTaskStatus.RUNNING || task.status == DownloadTaskStatus.QUEUED
                if (isActive) {
                    true
                } else if (remainingTerminalBudget > 0) {
                    remainingTerminalBudget -= 1
                    true
                } else {
                    false
                }
            }
        }
    }
}
