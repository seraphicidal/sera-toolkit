package dev.sera.toolkit.ui

import android.content.Intent
import androidx.compose.runtime.Immutable
import dev.sera.toolkit.data.SeraPreferences
import dev.sera.toolkit.data.ThemePreference
import dev.sera.toolkit.data.UpdateCheckResult
import dev.sera.toolkit.data.UserSettings
import dev.sera.toolkit.domain.HistoryEntry
import dev.sera.toolkit.domain.ResolvedSelection
import dev.sera.toolkit.domain.SelectionLogic
import dev.sera.toolkit.domain.SubtitleChoices
import dev.sera.toolkit.domain.TrimSummary
import dev.sera.toolkit.domain.TrimValidator
import dev.sera.toolkit.model.DownloadOption
import dev.sera.toolkit.model.HealthReport
import dev.sera.toolkit.model.JobError
import dev.sera.toolkit.model.MediaInfo
import dev.sera.toolkit.model.MediaItem
import dev.sera.toolkit.model.MediaKind
import dev.sera.toolkit.model.PackagingMode
import dev.sera.toolkit.model.ServiceInfo
import dev.sera.toolkit.model.SubtitleFormat
import dev.sera.toolkit.model.SubtitleRequest
import kotlinx.coroutines.flow.Flow

@Immutable
sealed interface PendingMainDownloadAction {
    data object CurrentSelection : PendingMainDownloadAction
    data object Batch : PendingMainDownloadAction
    data class Retry(val taskId: String) : PendingMainDownloadAction
}

@Immutable
data class HomeUiState(
    val urlInput: String = "",
    val analyzing: Boolean = false,
    val analyzedUrl: String? = null,
    val mediaInfo: MediaInfo? = null,
    val selectedIds: Set<String> = emptySet(),
    val selectedKind: MediaKind = MediaKind.VIDEO,
    val selectedLabel: String? = null,
    val packaging: PackagingMode = PackagingMode.AUTO,
    val filename: String = "",
    val trimStart: String = "",
    val trimEnd: String = "",
    val subtitleTrack: String = "",
    val subtitleFormat: SubtitleFormat = SubtitleFormat.EMBED,
    val subtitlesOnly: Boolean = false,
    val showAdvanced: Boolean = false,
    val error: JobError? = null,
    val batchUrls: List<String> = emptyList(),
) {
    val activeKinds: List<MediaKind> by lazy(LazyThreadSafetyMode.NONE) {
        mediaInfo?.let { SelectionLogic.availableKinds(it, selectedIds) }.orEmpty()
    }

    val effectiveKind: MediaKind by lazy(LazyThreadSafetyMode.NONE) {
        if (selectedKind in activeKinds) selectedKind else activeKinds.firstOrNull() ?: selectedKind
    }

    val activeLabels: List<String> by lazy(LazyThreadSafetyMode.NONE) {
        mediaInfo?.let { SelectionLogic.qualityLabels(it, effectiveKind, selectedIds) }.orEmpty()
    }

    val effectiveLabel: String? by lazy(LazyThreadSafetyMode.NONE) {
        selectedLabel?.takeIf { it in activeLabels }
            ?: mediaInfo?.let { SelectionLogic.preferredLabelForKind(it, effectiveKind, selectedIds) }
            ?: activeLabels.firstOrNull()
    }

    val selection: ResolvedSelection? by lazy(LazyThreadSafetyMode.NONE) {
        mediaInfo?.let { SelectionLogic.resolveSelection(it, selectedIds, effectiveKind, effectiveLabel) }
    }

    val singleItem: MediaItem? by lazy(LazyThreadSafetyMode.NONE) {
        val info = mediaInfo ?: return@lazy null
        val resolved = selection ?: return@lazy null
        if (resolved.fileCount != 1) return@lazy null
        val firstOpt = resolved.optionIds.firstOrNull()
        info.items.firstOrNull { item -> item.options.any { it.id == firstOpt } }
            ?: info.items.firstOrNull { it.id in selectedIds }
    }

    val singleOption: DownloadOption? by lazy(LazyThreadSafetyMode.NONE) {
        singleItem?.options?.firstOrNull { it.id == selection?.optionIds?.firstOrNull() }
    }

    val subtitleChoices: SubtitleChoices? by lazy(LazyThreadSafetyMode.NONE) {
        SelectionLogic.subtitleChoices(singleItem, singleOption)
    }

    val canTrim: Boolean by lazy(LazyThreadSafetyMode.NONE) {
        val item = singleItem ?: return@lazy false
        val kind = singleOption?.kind ?: effectiveKind
        item.id.isNotEmpty() && (kind == MediaKind.VIDEO || kind == MediaKind.AUDIO)
    }

    val rawTrimSummary: TrimSummary by lazy(LazyThreadSafetyMode.NONE) {
        if (canTrim && singleItem != null) {
            TrimValidator.summarizeTrim(
                start = trimStart,
                end = trimEnd,
                durationSeconds = singleItem?.duration,
                totalBytes = selection?.totalBytes,
            )
        } else {
            TrimSummary.None
        }
    }

    val rawSubtitlesRequest: SubtitleRequest? by lazy(LazyThreadSafetyMode.NONE) {
        SelectionLogic.subtitleRequest(
            choices = subtitleChoices,
            value = subtitleTrack,
            format = subtitleFormat,
            only = subtitlesOnly,
        )
    }

    val effectiveSubtitlesRequest: SubtitleRequest? by lazy(LazyThreadSafetyMode.NONE) {
        if (rawTrimSummary != TrimSummary.None) null else rawSubtitlesRequest
    }

    val effectiveTrimSummary: TrimSummary by lazy(LazyThreadSafetyMode.NONE) {
        if (effectiveSubtitlesRequest != null) TrimSummary.None else rawTrimSummary
    }
}

@Immutable
sealed interface ConnectionTestState {
    data object Idle : ConnectionTestState
    data object Testing : ConnectionTestState
    data class Success(
        val health: HealthReport,
        val serviceInfo: ServiceInfo,
    ) : ConnectionTestState
    data class Failure(val error: JobError) : ConnectionTestState
}

@Immutable
sealed interface ServerUrlResolution {
    data object BlankDefault : ServerUrlResolution
    data class Valid(val normalizedUrl: String) : ServerUrlResolution
    data class Invalid(val error: JobError) : ServerUrlResolution
}

@Immutable
sealed interface UpdateCheckState {
    data object Idle : UpdateCheckState
    data object Checking : UpdateCheckState
    data class Completed(val result: UpdateCheckResult) : UpdateCheckState
}

@Immutable
sealed interface AppUpdateInstallState {
    data object Idle : AppUpdateInstallState
    data class NeedsPermission(val update: UpdateCheckResult.UpdateAvailable) : AppUpdateInstallState
    data class Downloading(
        val update: UpdateCheckResult.UpdateAvailable,
        val bytesDownloaded: Long,
        val totalBytes: Long?,
    ) : AppUpdateInstallState
    data class Verifying(val update: UpdateCheckResult.UpdateAvailable) : AppUpdateInstallState
    data class Installing(val update: UpdateCheckResult.UpdateAvailable) : AppUpdateInstallState
    data class PendingConfirmation(
        val update: UpdateCheckResult.UpdateAvailable,
        val confirmIntent: Intent,
    ) : AppUpdateInstallState
    data class Installed(val versionName: String) : AppUpdateInstallState
    data class Error(
        val update: UpdateCheckResult.UpdateAvailable,
        val message: String,
    ) : AppUpdateInstallState
}

@Immutable
data class SnackbarEvent(
    val message: String,
    val openDownloadsAction: Boolean = false,
)

internal interface MainViewModelPreferences {
    val settings: Flow<UserSettings>
    val history: Flow<List<HistoryEntry>>
    suspend fun setPreferredKind(kind: MediaKind?)
    suspend fun removeHistoryEntry(jobId: String)
    suspend fun clearHistory()
    suspend fun setServerUrl(url: String)
    suspend fun resetServerUrl()
    suspend fun setThemePreference(preference: ThemePreference)
    suspend fun setQuickDownload(enabled: Boolean)
    suspend fun setWifiOnly(enabled: Boolean)
    suspend fun setNotificationsPrompted(prompted: Boolean)
    suspend fun setLastUpdateCheckAtMs(epochMs: Long) {}
}

internal class SeraMainViewModelPreferences(
    private val preferences: SeraPreferences,
) : MainViewModelPreferences {
    override val settings: Flow<UserSettings> = preferences.settings
    override val history: Flow<List<HistoryEntry>> = preferences.history
    override suspend fun setPreferredKind(kind: MediaKind?) = preferences.setPreferredKind(kind)
    override suspend fun removeHistoryEntry(jobId: String) = preferences.removeHistoryEntry(jobId)
    override suspend fun clearHistory() = preferences.clearHistory()
    override suspend fun setServerUrl(url: String) = preferences.setServerUrl(url)
    override suspend fun resetServerUrl() = preferences.resetServerUrl()
    override suspend fun setThemePreference(preference: ThemePreference) = preferences.setThemePreference(preference)
    override suspend fun setQuickDownload(enabled: Boolean) = preferences.setQuickDownload(enabled)
    override suspend fun setWifiOnly(enabled: Boolean) = preferences.setWifiOnly(enabled)
    override suspend fun setNotificationsPrompted(prompted: Boolean) = preferences.setNotificationsPrompted(prompted)
    override suspend fun setLastUpdateCheckAtMs(epochMs: Long) = preferences.setLastUpdateCheckAtMs(epochMs)
}
