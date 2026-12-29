package dev.sera.node.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.ErrorOutline
import androidx.compose.material.icons.rounded.Pause
import androidx.compose.material.icons.rounded.PlayArrow
import androidx.compose.material.icons.rounded.Settings
import androidx.compose.material.icons.rounded.Stop
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import dev.sera.node.R
import dev.sera.node.data.NodeSettings
import dev.sera.node.extractor.ALL_OTHER_PROVIDER_IDS
import dev.sera.node.model.NetworkTransport
import dev.sera.node.model.NodeRole
import dev.sera.node.service.NodeRuntimeSnapshot
import dev.sera.node.service.NodeServiceState
import dev.sera.node.ui.theme.LocalSeraPalette
import kotlinx.coroutines.delay

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun NodeControlCard(
    settings: NodeSettings,
    snapshot: NodeRuntimeSnapshot,
    effectiveTransport: NetworkTransport,
    onStartNode: () -> Unit,
    onStopNode: () -> Unit,
    onPauseNode: () -> Unit,
    onResumeNode: () -> Unit,
    onOpenSettings: () -> Unit,
) {
    val palette = LocalSeraPalette.current
    val transportLabel = effectiveTransport.displayLabel

    val (pillColor, pillBg, pillText) = when (snapshot.serviceState) {
        NodeServiceState.IDLE_POLLING -> {
            val label = if (effectiveTransport == NetworkTransport.NONE) {
                stringResource(R.string.status_online)
            } else {
                stringResource(R.string.status_online_transport, transportLabel)
            }
            Triple(palette.success, palette.successWash, label)
        }

        NodeServiceState.RUNNING_TASK -> {
            val label = if (effectiveTransport == NetworkTransport.NONE) {
                stringResource(R.string.status_working)
            } else {
                stringResource(R.string.status_working_transport, transportLabel)
            }
            Triple(palette.accent, palette.accentWash, label)
        }

        NodeServiceState.UPDATING -> Triple(palette.accent, palette.accentWash, stringResource(R.string.status_updating))
        NodeServiceState.PAUSED -> Triple(palette.warning, palette.warningWash, stringResource(R.string.status_paused))
        NodeServiceState.WAITING_CHARGING,
        NodeServiceState.WAITING_NETWORK,
        NodeServiceState.RECONNECTING,
        NodeServiceState.STARTING,
        -> Triple(palette.warning, palette.warningWash, snapshot.serviceState.label)

        NodeServiceState.AUTH_ERROR,
        NodeServiceState.UNCONFIGURED,
        -> Triple(palette.danger, palette.dangerWash, snapshot.serviceState.label)

        NodeServiceState.STOPPED -> Triple(palette.inkMuted, palette.sunken, stringResource(R.string.status_stopped))
    }

    val isRunning = snapshot.isServiceRunning
    val isPaused = snapshot.serviceState == NodeServiceState.PAUSED
    val activeProviderCount = remember(
        settings.enableYoutube,
        settings.enableInstagram,
        settings.enableAllProviders,
    ) {
        settings.activeProviders().size
    }
    val statusContentDesc = stringResource(R.string.cd_node_status, pillText)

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
                horizontalArrangement = Arrangement.spacedBy(10.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = settings.nodeId.ifBlank { "android-node" },
                        style = MaterialTheme.typography.titleLarge,
                        color = palette.ink,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Text(
                        text = if (settings.isConfigured) {
                            settings.apiBaseUrl
                        } else {
                            stringResource(R.string.node_not_configured)
                        },
                        style = MaterialTheme.typography.bodyMedium,
                        color = palette.inkMuted,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }

                Surface(
                    shape = RoundedCornerShape(999.dp),
                    color = pillBg,
                    border = BorderStroke(1.dp, pillColor.copy(alpha = 0.35f)),
                    modifier = Modifier.semantics(mergeDescendants = true) {
                        liveRegion = LiveRegionMode.Polite
                        contentDescription = statusContentDesc
                    },
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .size(8.dp)
                                .clip(CircleShape)
                                .background(pillColor),
                        )
                        Text(
                            text = pillText,
                            style = MaterialTheme.typography.labelMedium,
                            color = pillColor,
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 1,
                        )
                    }
                }
            }

            val isBackupRole = settings.nodeRole == NodeRole.BACKUP
            Surface(
                shape = RoundedCornerShape(10.dp),
                color = if (isBackupRole) palette.sunken else palette.accentWash,
                border = BorderStroke(
                    1.dp,
                    if (isBackupRole) palette.line else palette.accent.copy(alpha = 0.3f),
                ),
            ) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 12.dp, vertical = 10.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Surface(
                            shape = RoundedCornerShape(999.dp),
                            color = if (isBackupRole) palette.warningWash else palette.accent,
                            border = if (isBackupRole) {
                                BorderStroke(1.dp, palette.warning.copy(alpha = 0.35f))
                            } else {
                                null
                            },
                        ) {
                            Text(
                                text = stringResource(
                                    if (isBackupRole) R.string.role_backup_badge else R.string.role_primary_badge,
                                ),
                                style = MaterialTheme.typography.labelSmall,
                                color = if (isBackupRole) palette.warning else palette.accentInk,
                                fontWeight = FontWeight.SemiBold,
                                modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp),
                            )
                        }
                        Text(
                            text = stringResource(
                                if (isBackupRole) R.string.role_backup_heading else R.string.role_primary_heading,
                            ),
                            style = MaterialTheme.typography.labelMedium,
                            color = palette.ink,
                            fontWeight = FontWeight.Medium,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    Text(
                        text = stringResource(
                            if (isBackupRole) R.string.role_backup_summary else R.string.role_primary_summary,
                        ),
                        style = MaterialTheme.typography.bodyMedium,
                        color = palette.inkMuted,
                    )
                }
            }

            NodeTimingMetricsRow(
                isServiceRunning = snapshot.isServiceRunning,
                startedAtMs = snapshot.startedAtMs,
                lastPollSuccessAtMs = snapshot.lastPollSuccessAtMs,
                transportLabel = transportLabel,
            )

            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                CapabilityChip(
                    label = if (activeProviderCount == 1) {
                        stringResource(R.string.chip_one_provider)
                    } else {
                        stringResource(R.string.chip_many_providers, activeProviderCount)
                    },
                    active = activeProviderCount > 0,
                )
                if (settings.enableYoutube) {
                    CapabilityChip(label = stringResource(R.string.chip_youtube), active = true)
                }
                if (settings.enableInstagram) {
                    val igLabel = if (settings.instagramSessionId.isNotBlank()) {
                        stringResource(R.string.chip_instagram_session)
                    } else {
                        stringResource(R.string.chip_instagram)
                    }
                    CapabilityChip(label = igLabel, active = true)
                }
                if (settings.enableAllProviders) {
                    CapabilityChip(
                        label = stringResource(R.string.chip_other_sites, ALL_OTHER_PROVIDER_IDS.size),
                        active = true,
                    )
                }
                CapabilityChip(
                    label = stringResource(R.string.chip_capacity, settings.preferredCapacity),
                    active = false,
                )
                if (snapshot.isCharging) {
                    CapabilityChip(label = stringResource(R.string.chip_charging), active = true)
                }
            }

            if (snapshot.lastError != null) {
                Surface(
                    shape = RoundedCornerShape(10.dp),
                    color = palette.dangerWash,
                    border = BorderStroke(1.dp, palette.danger.copy(alpha = 0.35f)),
                    modifier = Modifier.semantics(mergeDescendants = true) {
                        liveRegion = LiveRegionMode.Polite
                    },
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
                            contentDescription = stringResource(R.string.cd_error),
                            tint = palette.danger,
                            modifier = Modifier.size(18.dp),
                        )
                        Text(
                            text = snapshot.lastError,
                            style = MaterialTheme.typography.bodyMedium,
                            color = palette.danger,
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                if (!settings.isConfigured) {
                    Button(
                        onClick = onOpenSettings,
                        modifier = Modifier
                            .weight(1f)
                            .heightIn(min = 48.dp),
                    ) {
                        Icon(Icons.Rounded.Settings, contentDescription = null, modifier = Modifier.size(18.dp))
                        Spacer(modifier = Modifier.width(6.dp))
                        Text(stringResource(R.string.action_configure_node))
                    }
                } else if (!isRunning) {
                    Button(
                        onClick = onStartNode,
                        modifier = Modifier
                            .weight(1f)
                            .heightIn(min = 48.dp),
                    ) {
                        Icon(Icons.Rounded.PlayArrow, contentDescription = null, modifier = Modifier.size(18.dp))
                        Spacer(modifier = Modifier.width(6.dp))
                        Text(stringResource(R.string.action_start_node))
                    }
                    if (snapshot.serviceState == NodeServiceState.AUTH_ERROR) {
                        OutlinedButton(
                            onClick = onOpenSettings,
                            modifier = Modifier.heightIn(min = 48.dp),
                        ) {
                            Icon(Icons.Rounded.Settings, contentDescription = null, modifier = Modifier.size(18.dp))
                            Spacer(modifier = Modifier.width(6.dp))
                            Text(stringResource(R.string.action_token))
                        }
                    }
                } else {
                    if (isPaused) {
                        Button(
                            onClick = onResumeNode,
                            modifier = Modifier
                                .weight(1f)
                                .heightIn(min = 48.dp),
                        ) {
                            Icon(Icons.Rounded.PlayArrow, contentDescription = null, modifier = Modifier.size(18.dp))
                            Spacer(modifier = Modifier.width(6.dp))
                            Text(stringResource(R.string.action_resume))
                        }
                    } else {
                        FilledTonalButton(
                            onClick = onPauseNode,
                            modifier = Modifier
                                .weight(1f)
                                .heightIn(min = 48.dp),
                        ) {
                            Icon(Icons.Rounded.Pause, contentDescription = null, modifier = Modifier.size(18.dp))
                            Spacer(modifier = Modifier.width(6.dp))
                            Text(stringResource(R.string.action_pause))
                        }
                    }
                    OutlinedButton(
                        onClick = onStopNode,
                        modifier = Modifier
                            .weight(1f)
                            .heightIn(min = 48.dp),
                        colors = ButtonDefaults.outlinedButtonColors(contentColor = palette.danger),
                        border = BorderStroke(1.dp, palette.danger.copy(alpha = 0.5f)),
                    ) {
                        Icon(Icons.Rounded.Stop, contentDescription = null, modifier = Modifier.size(18.dp))
                        Spacer(modifier = Modifier.width(6.dp))
                        Text(stringResource(R.string.action_stop))
                    }
                }
            }
        }
    }
}

@Composable
private fun NodeTimingMetricsRow(
    isServiceRunning: Boolean,
    startedAtMs: Long?,
    lastPollSuccessAtMs: Long?,
    transportLabel: String,
) {
    val lifecycleOwner = LocalLifecycleOwner.current
    var nowMs by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(lifecycleOwner, isServiceRunning, startedAtMs, lastPollSuccessAtMs) {
        if (!isServiceRunning && lastPollSuccessAtMs == null) return@LaunchedEffect
        lifecycleOwner.repeatOnLifecycle(Lifecycle.State.STARTED) {
            while (isServiceRunning || lastPollSuccessAtMs != null) {
                nowMs = System.currentTimeMillis()
                val interval = if (startedAtMs != null && nowMs - startedAtMs < 60_000L) 1_000L else 15_000L
                delay(interval)
            }
        }
    }

    val offlineLabel = stringResource(R.string.value_offline)
    val neverLabel = stringResource(R.string.value_never)
    val uptimeValue = remember(isServiceRunning, startedAtMs, nowMs, offlineLabel) {
        if (isServiceRunning && startedAtMs != null && nowMs >= startedAtMs) {
            formatDuration(nowMs - startedAtMs)
        } else {
            offlineLabel
        }
    }
    val lastPollValue = if (lastPollSuccessAtMs == null || lastPollSuccessAtMs <= 0L) {
        neverLabel
    } else {
        formatRelativeAgeText(nowMs - lastPollSuccessAtMs)
    }

    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        MetricTile(
            label = stringResource(R.string.metric_uptime),
            value = uptimeValue,
            modifier = Modifier.weight(1f),
        )
        MetricTile(
            label = stringResource(R.string.metric_network),
            value = transportLabel,
            modifier = Modifier.weight(1f),
        )
        MetricTile(
            label = stringResource(R.string.metric_last_poll),
            value = lastPollValue,
            modifier = Modifier.weight(1f),
        )
    }
}

@Composable
internal fun CapabilityChip(label: String, active: Boolean) {
    val palette = LocalSeraPalette.current
    Surface(
        shape = RoundedCornerShape(8.dp),
        color = if (active) palette.accentWash else palette.sunken,
        border = BorderStroke(1.dp, if (active) palette.accent.copy(alpha = 0.3f) else palette.line),
    ) {
        Text(
            text = label,
            style = MaterialTheme.typography.labelMedium,
            color = if (active) palette.accent else palette.inkMuted,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp),
        )
    }
}

@Composable
internal fun MetricTile(
    label: String,
    value: String,
    modifier: Modifier = Modifier,
) {
    val palette = LocalSeraPalette.current
    Surface(
        modifier = modifier,
        shape = RoundedCornerShape(10.dp),
        color = palette.sunken,
    ) {
        Column(
            modifier = Modifier.padding(10.dp),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Text(
                text = label,
                style = MaterialTheme.typography.labelSmall,
                color = palette.inkMuted,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                text = value,
                style = MaterialTheme.typography.titleMedium,
                color = palette.ink,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

private fun formatDuration(durationMs: Long): String {
    val totalSeconds = (durationMs / 1000L).coerceAtLeast(0L)
    val days = totalSeconds / 86_400L
    val hours = (totalSeconds % 86_400L) / 3_600L
    val minutes = (totalSeconds % 3_600L) / 60L
    val seconds = totalSeconds % 60L
    return when {
        days > 0L -> "${days}d ${hours}h"
        hours > 0L -> "${hours}h ${minutes}m"
        minutes > 0L -> "${minutes}m ${seconds}s"
        else -> "${seconds}s"
    }
}

@Composable
private fun formatRelativeAgeText(ageMs: Long): String {
    val seconds = (ageMs / 1000L).coerceAtLeast(0L)
    return when {
        seconds < 5L -> stringResource(R.string.value_just_now)
        seconds < 60L -> stringResource(R.string.value_seconds_ago, seconds)
        seconds < 3_600L -> stringResource(R.string.value_minutes_ago, seconds / 60L)
        seconds < 86_400L -> stringResource(R.string.value_hours_ago, seconds / 3_600L)
        else -> stringResource(R.string.value_days_ago, seconds / 86_400L)
    }
}
