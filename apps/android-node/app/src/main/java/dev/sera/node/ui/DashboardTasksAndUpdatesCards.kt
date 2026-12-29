package dev.sera.node.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.CheckCircle
import androidx.compose.material.icons.rounded.CloudDownload
import androidx.compose.material.icons.rounded.ErrorOutline
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.sera.node.BuildConfig
import dev.sera.node.R
import dev.sera.node.data.NodeSettings
import dev.sera.node.data.TaskActivityStore
import dev.sera.node.extractor.formatBytes
import dev.sera.node.model.NodeRole
import dev.sera.node.service.NodeRuntimeSnapshot
import dev.sera.node.service.NodeServiceState
import dev.sera.node.ui.theme.LocalSeraPalette
import dev.sera.node.updater.UpdateState
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

@Composable
internal fun ActiveTasksCard(
    settings: NodeSettings,
    snapshot: NodeRuntimeSnapshot,
    ipLabels: Map<String, String>,
) {
    val palette = LocalSeraPalette.current
    Card(
        shape = RoundedCornerShape(16.dp),
        colors = CardDefaults.cardColors(containerColor = palette.surface),
        border = BorderStroke(1.dp, palette.line),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = stringResource(R.string.tasks_card_title),
                    style = MaterialTheme.typography.titleMedium,
                    color = palette.ink,
                )
                val totalFinished = settings.completedTasksCount + settings.failedTasksCount
                if (totalFinished > 0L) {
                    val rate = ((settings.completedTasksCount * 100L) / totalFinished).toInt()
                    Text(
                        text = stringResource(R.string.tasks_success_rate, rate),
                        style = MaterialTheme.typography.labelMedium,
                        color = palette.inkMuted,
                    )
                }
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                MetricTile(
                    label = stringResource(R.string.metric_session),
                    value = snapshot.completedTasksSession.toString(),
                    modifier = Modifier.weight(1f),
                )
                MetricTile(
                    label = stringResource(R.string.metric_completed),
                    value = settings.completedTasksCount.toString(),
                    modifier = Modifier.weight(1f),
                )
                MetricTile(
                    label = stringResource(R.string.metric_failed),
                    value = settings.failedTasksCount.toString(),
                    modifier = Modifier.weight(1f),
                )
            }

            if (snapshot.activeTasks.isEmpty()) {
                val emptyTasksLabel = if (
                    settings.nodeRole == NodeRole.BACKUP &&
                    snapshot.serviceState == NodeServiceState.IDLE_POLLING
                ) {
                    stringResource(R.string.tasks_empty_backup)
                } else {
                    stringResource(R.string.tasks_empty_default)
                }
                Surface(
                    shape = RoundedCornerShape(10.dp),
                    color = palette.sunken,
                ) {
                    Text(
                        text = emptyTasksLabel,
                        style = MaterialTheme.typography.bodyMedium,
                        color = palette.inkMuted,
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(12.dp),
                    )
                }
            } else {
                snapshot.activeTasks.forEach { task ->
                    val pct = task.percent.toInt().coerceIn(0, 100)
                    val progressDesc = stringResource(R.string.cd_task_progress, task.providerId, task.kind, pct)
                    Surface(
                        shape = RoundedCornerShape(10.dp),
                        color = palette.sunken,
                        border = BorderStroke(1.dp, palette.line),
                    ) {
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(12.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Text(
                                    text = stringResource(R.string.task_header_format, task.providerId.uppercase(), task.kind),
                                    style = MaterialTheme.typography.labelMedium,
                                    color = palette.accent,
                                    fontWeight = FontWeight.SemiBold,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.weight(1f),
                                )
                                Text(
                                    text = stringResource(R.string.task_percent_format, pct),
                                    style = MaterialTheme.typography.labelMedium,
                                    color = palette.ink,
                                    fontWeight = FontWeight.SemiBold,
                                )
                            }
                            Text(
                                text = task.step,
                                style = MaterialTheme.typography.bodyMedium,
                                color = palette.ink,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                            )
                            val originLine = TaskActivityStore.formatOriginSummary(
                                ip = task.requesterIp,
                                place = task.requesterPlace,
                                countryCode = task.requesterCountryCode,
                                ipLabels = ipLabels,
                            )
                            if (originLine != null) {
                                Text(
                                    text = stringResource(R.string.task_origin_format, originLine),
                                    style = MaterialTheme.typography.labelSmall,
                                    color = palette.inkMuted,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                            LinearProgressIndicator(
                                progress = { (task.percent.toFloat() / 100f).coerceIn(0f, 1f) },
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .height(6.dp)
                                    .clip(RoundedCornerShape(999.dp))
                                    .semantics {
                                        contentDescription = progressDesc
                                    },
                            )
                            val telemetryLine = buildTaskTelemetryLine(
                                bytesDownloaded = task.bytesDownloaded,
                                bytesTotal = task.bytesTotal,
                                speedBytesPerSecond = task.speedBytesPerSecond,
                                etaSeconds = task.etaSeconds,
                            )
                            if (telemetryLine != null) {
                                Text(
                                    text = telemetryLine,
                                    style = MaterialTheme.typography.labelSmall,
                                    color = palette.inkMuted,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
internal fun VersionsAndUpdatesCard(
    settings: NodeSettings,
    updateState: UpdateState,
    onCheckAllUpdates: () -> Unit,
    onForceRefreshTools: () -> Unit,
) {
    val palette = LocalSeraPalette.current
    val tools = updateState.toolsVersionInfo
    val locale = Locale.getDefault()
    val timestampFormatter = remember(locale) {
        DateTimeFormatter.ofPattern("MMM d, HH:mm", locale).withZone(ZoneId.systemDefault())
    }
    val neverLabel = stringResource(R.string.value_never)
    val lastCheckMs = maxOf(updateState.lastCheckAt, settings.lastUpdateCheckAt)
    val lastCheckLabel = remember(lastCheckMs, timestampFormatter, neverLabel) {
        if (lastCheckMs <= 0L) neverLabel else timestampFormatter.format(Instant.ofEpochMilli(lastCheckMs))
    }

    val jsRuntimeText = when {
        !tools.jsRuntimeName.isNullOrBlank() -> if (tools.ejsScriptsReady) {
            stringResource(R.string.version_value_ejs_ready, tools.jsRuntimeName)
        } else {
            tools.jsRuntimeName
        }

        !tools.ready && tools.error.isNullOrBlank() -> stringResource(R.string.version_value_initializing)
        else -> stringResource(R.string.version_value_unavailable)
    }
    val jsRuntimeColor = if (tools.jsRuntimeName.isNullOrBlank() && (tools.ready || !tools.error.isNullOrBlank())) {
        palette.warning
    } else {
        palette.ink
    }
    val checkingUpdatesDesc = stringResource(R.string.cd_checking_updates)

    Card(
        shape = RoundedCornerShape(16.dp),
        colors = CardDefaults.cardColors(containerColor = palette.surface),
        border = BorderStroke(1.dp, palette.line),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = stringResource(R.string.updates_card_title),
                    style = MaterialTheme.typography.titleMedium,
                    color = palette.ink,
                )
                when {
                    updateState.isChecking -> {
                        CircularProgressIndicator(
                            modifier = Modifier
                                .size(18.dp)
                                .semantics { contentDescription = checkingUpdatesDesc },
                            strokeWidth = 2.dp,
                        )
                    }

                    !tools.error.isNullOrBlank() -> {
                        Icon(
                            imageVector = Icons.Rounded.ErrorOutline,
                            contentDescription = stringResource(R.string.cd_tool_error),
                            tint = palette.danger,
                            modifier = Modifier.size(18.dp),
                        )
                    }

                    tools.ready -> {
                        Icon(
                            imageVector = Icons.Rounded.CheckCircle,
                            contentDescription = stringResource(R.string.cd_tools_ready),
                            tint = palette.success,
                            modifier = Modifier.size(18.dp),
                        )
                    }
                }
            }

            VersionRow(
                stringResource(R.string.version_label_app),
                stringResource(R.string.version_value_app, BuildConfig.VERSION_NAME, BuildConfig.VERSION_CODE),
            )
            VersionRow(
                stringResource(R.string.version_label_ytdlp),
                tools.ytdlpVersion ?: stringResource(
                    if (!tools.error.isNullOrBlank()) R.string.version_value_unavailable else R.string.version_value_initializing,
                ),
            )
            VersionRow(
                stringResource(R.string.version_label_ffmpeg),
                tools.ffmpegVersion ?: stringResource(
                    when {
                        tools.ready -> R.string.version_value_bundled
                        !tools.error.isNullOrBlank() -> R.string.version_value_unavailable
                        else -> R.string.version_value_pending
                    },
                ),
            )
            VersionRow(stringResource(R.string.version_label_js_runtime), jsRuntimeText, valueColor = jsRuntimeColor)
            VersionRow(
                stringResource(R.string.version_label_hot_config),
                (updateState.manifestHash ?: settings.cachedManifestHash)?.take(12)
                    ?: stringResource(R.string.version_value_default),
            )
            VersionRow(stringResource(R.string.version_label_last_check), lastCheckLabel)

            if (!tools.error.isNullOrBlank()) {
                Surface(
                    shape = RoundedCornerShape(10.dp),
                    color = palette.dangerWash,
                    border = BorderStroke(1.dp, palette.danger.copy(alpha = 0.35f)),
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(10.dp),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.ErrorOutline,
                            contentDescription = stringResource(R.string.cd_runtime_error),
                            tint = palette.danger,
                            modifier = Modifier.size(18.dp),
                        )
                        Text(
                            text = tools.error,
                            style = MaterialTheme.typography.bodyMedium,
                            color = palette.danger,
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
            }

            updateState.availableAppUpdate?.let { available ->
                var notesExpanded by rememberSaveable(available.versionCode) { mutableStateOf(false) }
                val notes = available.releaseNotes?.trim()?.takeIf { it.isNotEmpty() }
                Surface(
                    shape = RoundedCornerShape(10.dp),
                    color = palette.accentWash,
                    border = BorderStroke(1.dp, palette.accent.copy(alpha = 0.3f)),
                ) {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(12.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        Text(
                            text = stringResource(
                                R.string.updates_app_available,
                                available.versionName,
                                available.versionCode,
                            ),
                            style = MaterialTheme.typography.labelMedium,
                            color = palette.accent,
                            fontWeight = FontWeight.SemiBold,
                        )
                        if (notes != null) {
                            Text(
                                text = notes,
                                style = MaterialTheme.typography.bodyMedium,
                                color = palette.ink,
                                maxLines = if (notesExpanded) Int.MAX_VALUE else 3,
                                overflow = TextOverflow.Ellipsis,
                            )
                            if (notes.length > 140 || notes.count { it == '\n' } >= 3) {
                                TextButton(
                                    onClick = { notesExpanded = !notesExpanded },
                                    modifier = Modifier.align(Alignment.End),
                                ) {
                                    Text(
                                        stringResource(
                                            if (notesExpanded) R.string.action_show_less else R.string.action_read_release_notes,
                                        ),
                                    )
                                }
                            }
                        }
                    }
                }
            }

            updateState.apkDownloadProgressPercent?.let { pct ->
                val apkProgressDesc = stringResource(R.string.cd_apk_download_progress, pct)
                HorizontalDivider(color = palette.line)
                Text(
                    text = stringResource(R.string.updates_downloading_apk, pct),
                    style = MaterialTheme.typography.labelMedium,
                    color = palette.accent,
                )
                LinearProgressIndicator(
                    progress = { (pct / 100f).coerceIn(0f, 1f) },
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(6.dp)
                        .clip(RoundedCornerShape(999.dp))
                        .semantics {
                            contentDescription = apkProgressDesc
                        },
                )
            }

            updateState.lastResultMessage?.let { msg ->
                Text(
                    text = msg,
                    style = MaterialTheme.typography.bodyMedium,
                    color = palette.inkMuted,
                )
            }

            updateState.lastError?.let { err ->
                Text(
                    text = err,
                    style = MaterialTheme.typography.bodyMedium,
                    color = palette.danger,
                )
            }

            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Button(
                    onClick = onCheckAllUpdates,
                    enabled = !updateState.isChecking,
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 48.dp),
                ) {
                    Icon(Icons.Rounded.CloudDownload, contentDescription = null, modifier = Modifier.size(18.dp))
                    Spacer(modifier = Modifier.width(6.dp))
                    Text(stringResource(R.string.action_check_all_updates))
                }

                OutlinedButton(
                    onClick = onForceRefreshTools,
                    enabled = !updateState.isChecking,
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 48.dp),
                ) {
                    Icon(Icons.Rounded.Refresh, contentDescription = null, modifier = Modifier.size(18.dp))
                    Spacer(modifier = Modifier.width(6.dp))
                    Text(stringResource(R.string.action_force_refresh_tools))
                }
            }
        }
    }
}

@Composable
private fun VersionRow(
    label: String,
    value: String,
    valueColor: Color = LocalSeraPalette.current.ink,
) {
    val palette = LocalSeraPalette.current
    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalAlignment = Alignment.Top,
    ) {
        Text(
            text = label,
            style = MaterialTheme.typography.bodyMedium,
            color = palette.inkMuted,
            maxLines = 1,
        )
        Text(
            text = value,
            style = MaterialTheme.typography.bodyMedium,
            color = valueColor,
            fontWeight = FontWeight.Medium,
            textAlign = TextAlign.End,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
    }
}

private fun buildTaskTelemetryLine(
    bytesDownloaded: Long?,
    bytesTotal: Long?,
    speedBytesPerSecond: Double?,
    etaSeconds: Double?,
): String? {
    val parts = buildList {
        if (bytesDownloaded != null && bytesDownloaded >= 0L) {
            val bytesText = if (bytesTotal != null && bytesTotal > 0L) {
                "${formatBytes(bytesDownloaded.toDouble())} / ${formatBytes(bytesTotal.toDouble())}"
            } else {
                formatBytes(bytesDownloaded.toDouble())
            }
            add(bytesText)
        }
        if (speedBytesPerSecond != null && speedBytesPerSecond.isFinite() && speedBytesPerSecond > 0.0) {
            add("${formatBytes(speedBytesPerSecond)}/s")
        }
        if (etaSeconds != null && etaSeconds.isFinite() && etaSeconds >= 0.0) {
            add("ETA ${formatEta(etaSeconds)}")
        }
    }
    return parts.takeIf { it.isNotEmpty() }?.joinToString(" • ")
}

private fun formatEta(secondsDouble: Double): String {
    val totalSeconds = secondsDouble.toLong().coerceAtLeast(0L)
    val hours = totalSeconds / 3_600L
    val minutes = (totalSeconds % 3_600L) / 60L
    val seconds = totalSeconds % 60L
    return when {
        hours > 0L -> "${hours}h ${minutes}m"
        minutes > 0L -> "${minutes}m ${seconds}s"
        else -> "${seconds}s"
    }
}
