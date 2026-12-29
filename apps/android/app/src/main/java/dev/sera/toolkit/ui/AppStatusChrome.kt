package dev.sera.toolkit.ui

import android.content.Intent
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.SystemUpdate
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.sera.toolkit.R
import dev.sera.toolkit.data.UpdateCheckResult
import dev.sera.toolkit.domain.Formatters
import dev.sera.toolkit.domain.HealthLight
import dev.sera.toolkit.domain.HealthModel
import dev.sera.toolkit.domain.HealthState
import dev.sera.toolkit.model.ServiceInfo
import dev.sera.toolkit.ui.theme.LocalSeraPalette

@Composable
internal fun UpdateAvailableBanner(
    update: UpdateCheckResult.UpdateAvailable,
    installState: AppUpdateInstallState,
    onUpdateClick: () -> Unit,
    onCancelClick: () -> Unit,
    onLaunchPendingInstall: (Intent) -> Unit,
    onDismiss: () -> Unit,
) {
    val palette = LocalSeraPalette.current
    val isError = installState is AppUpdateInstallState.Error
    val containerColor = if (isError) palette.dangerWash else palette.accentWash
    val accentTint = if (isError) palette.danger else palette.accent

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(containerColor)
            .padding(horizontal = 14.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Icon(
                imageVector = Icons.Rounded.SystemUpdate,
                contentDescription = null,
                tint = accentTint,
                modifier = Modifier.size(18.dp),
            )
            Column(modifier = Modifier.weight(1f)) {
                val primaryText = when (installState) {
                    is AppUpdateInstallState.Downloading -> {
                        val total = installState.totalBytes
                        if (total != null && total > 0L) {
                            stringResource(
                                R.string.about_update_downloading_progress,
                                Formatters.formatBytes(installState.bytesDownloaded),
                                Formatters.formatBytes(total),
                            )
                        } else {
                            stringResource(R.string.about_update_downloading)
                        }
                    }
                    is AppUpdateInstallState.Verifying -> stringResource(R.string.about_update_verifying)
                    is AppUpdateInstallState.Installing -> stringResource(R.string.about_update_installing)
                    is AppUpdateInstallState.NeedsPermission -> stringResource(R.string.about_update_grant_permission)
                    is AppUpdateInstallState.PendingConfirmation -> stringResource(
                        R.string.about_update_confirm_hint,
                        update.versionName,
                    )
                    is AppUpdateInstallState.Error -> installState.message
                    is AppUpdateInstallState.Idle,
                    is AppUpdateInstallState.Installed,
                    -> stringResource(R.string.about_update_banner_title, update.versionName)
                }
                Text(
                    text = primaryText,
                    style = MaterialTheme.typography.bodyMedium,
                    fontWeight = FontWeight.Medium,
                    color = if (isError) palette.danger else palette.ink,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }

            when (installState) {
                is AppUpdateInstallState.Downloading,
                is AppUpdateInstallState.Verifying,
                is AppUpdateInstallState.Installing,
                -> {
                    TextButton(onClick = onCancelClick) {
                        Text(text = stringResource(R.string.action_cancel))
                    }
                }
                is AppUpdateInstallState.PendingConfirmation -> {
                    TextButton(onClick = { onLaunchPendingInstall(installState.confirmIntent) }) {
                        Text(text = stringResource(R.string.about_update_tap_to_install))
                    }
                }
                is AppUpdateInstallState.NeedsPermission -> {
                    TextButton(onClick = onUpdateClick) {
                        Text(text = stringResource(R.string.about_update_grant_permission))
                    }
                }
                is AppUpdateInstallState.Error -> {
                    TextButton(onClick = onUpdateClick) {
                        Text(text = stringResource(R.string.action_retry))
                    }
                    IconButton(
                        onClick = onDismiss,
                        modifier = Modifier.size(32.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Close,
                            contentDescription = stringResource(R.string.action_dismiss),
                            tint = palette.inkMuted,
                            modifier = Modifier.size(18.dp),
                        )
                    }
                }
                AppUpdateInstallState.Idle,
                is AppUpdateInstallState.Installed,
                -> {
                    TextButton(onClick = onUpdateClick) {
                        Text(text = stringResource(R.string.about_update_banner_action))
                    }
                    IconButton(
                        onClick = onDismiss,
                        modifier = Modifier.size(32.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Close,
                            contentDescription = stringResource(R.string.action_dismiss),
                            tint = palette.inkMuted,
                            modifier = Modifier.size(18.dp),
                        )
                    }
                }
            }
        }

        when (installState) {
            is AppUpdateInstallState.Downloading -> {
                val total = installState.totalBytes
                if (total != null && total > 0L) {
                    val fraction = (installState.bytesDownloaded.toFloat() / total.toFloat()).coerceIn(0f, 1f)
                    LinearProgressIndicator(
                        progress = { fraction },
                        modifier = Modifier.fillMaxWidth(),
                        color = palette.accent,
                        trackColor = palette.surface,
                    )
                } else {
                    LinearProgressIndicator(
                        modifier = Modifier.fillMaxWidth(),
                        color = palette.accent,
                        trackColor = palette.surface,
                    )
                }
            }
            is AppUpdateInstallState.Verifying,
            is AppUpdateInstallState.Installing,
            -> {
                LinearProgressIndicator(
                    modifier = Modifier.fillMaxWidth(),
                    color = palette.accent,
                    trackColor = palette.surface,
                )
            }
            else -> Unit
        }
    }
}

@Composable
internal fun ServerStatusPill(
    healthState: HealthState,
    onClick: () -> Unit,
) {
    val palette = LocalSeraPalette.current
    val dotColor = when (healthState.light) {
        HealthLight.GREEN -> palette.success
        HealthLight.AMBER -> palette.warning
        HealthLight.RED -> palette.danger
        HealthLight.UNKNOWN -> palette.inkFaint
    }

    Row(
        modifier = Modifier
            .padding(end = 12.dp)
            .clip(RoundedCornerShape(999.dp))
            .background(palette.sunken)
            .clickable(onClick = onClick)
            .padding(horizontal = 10.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Box(
            modifier = Modifier
                .size(8.dp)
                .clip(CircleShape)
                .background(dotColor),
        )
        Text(
            text = HealthModel.headlineHealth(healthState),
            style = MaterialTheme.typography.labelSmall,
            color = palette.inkMuted,
        )
    }
}

@Composable
internal fun ServerStatusDialog(
    healthState: HealthState,
    serviceInfo: ServiceInfo?,
    onRefresh: () -> Unit,
    onDismiss: () -> Unit,
) {
    val palette = LocalSeraPalette.current
    val lines = remember(healthState) { HealthModel.describeHealth(healthState) }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(text = stringResource(R.string.status_dialog_title)) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                lines.forEach { line ->
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        val lineDotColor = when {
                            line.pending && healthState.failures > 0 -> palette.warning
                            line.pending -> palette.inkFaint
                            line.ok -> palette.success
                            else -> palette.danger
                        }
                        Box(
                            modifier = Modifier
                                .size(8.dp)
                                .clip(CircleShape)
                                .background(lineDotColor),
                        )
                        Column {
                            Text(
                                text = line.label,
                                style = MaterialTheme.typography.bodyMedium,
                                color = palette.ink,
                            )
                            Text(
                                text = line.note,
                                style = MaterialTheme.typography.labelSmall,
                                color = palette.inkMuted,
                            )
                        }
                    }
                }

                val limits = serviceInfo?.limits
                if (limits != null) {
                    HorizontalDivider(color = palette.line)
                    Text(
                        text = stringResource(R.string.status_server_limits_heading).uppercase(),
                        style = MaterialTheme.typography.labelSmall,
                        color = palette.inkFaint,
                    )
                    Text(
                        text = stringResource(
                            R.string.status_limit_file_size,
                            Formatters.formatBytes(limits.maxFilesizeBytes),
                        ),
                        style = MaterialTheme.typography.bodyMedium,
                        color = palette.inkMuted,
                    )
                    Text(
                        text = stringResource(
                            R.string.status_limit_duration,
                            Formatters.formatLimitDuration(limits.maxDurationSeconds),
                        ),
                        style = MaterialTheme.typography.bodyMedium,
                        color = palette.inkMuted,
                    )
                    Text(
                        text = stringResource(
                            R.string.status_limit_items,
                            limits.maxItemsPerJob,
                        ),
                        style = MaterialTheme.typography.bodyMedium,
                        color = palette.inkMuted,
                    )
                    Text(
                        text = stringResource(
                            R.string.status_limit_retention,
                            Formatters.formatLimitDuration(limits.retentionSeconds),
                        ),
                        style = MaterialTheme.typography.bodyMedium,
                        color = palette.inkMuted,
                    )
                }
            }
        },
        confirmButton = {
            TextButton(onClick = onDismiss) {
                Text(text = stringResource(R.string.action_close))
            }
        },
        dismissButton = {
            TextButton(onClick = onRefresh) {
                Text(text = stringResource(R.string.status_refresh))
            }
        },
    )
}
