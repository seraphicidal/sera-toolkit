package dev.sera.node.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.BatteryChargingFull
import androidx.compose.material.icons.rounded.ExpandLess
import androidx.compose.material.icons.rounded.ExpandMore
import androidx.compose.material.icons.rounded.NotificationsActive
import androidx.compose.material.icons.rounded.SecurityUpdate
import androidx.compose.material.icons.rounded.Settings
import androidx.compose.material.icons.rounded.SystemUpdate
import androidx.compose.material.icons.rounded.Tune
import androidx.compose.material.icons.rounded.Warning
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.sera.node.R
import dev.sera.node.data.NodeSettings
import dev.sera.node.ui.theme.LocalSeraPalette

private data class ChecklistItem(
    val icon: ImageVector,
    val title: String,
    val subtitle: String,
    val actionLabel: String,
    val accentColor: Color,
    val onClick: () -> Unit,
)

@Composable
internal fun SecretStorageWarningBannerCard(
    message: String,
    onOpenSettings: () -> Unit,
) {
    val palette = LocalSeraPalette.current
    Card(
        shape = RoundedCornerShape(14.dp),
        colors = CardDefaults.cardColors(containerColor = palette.warningWash),
        border = BorderStroke(1.dp, palette.warning.copy(alpha = 0.4f)),
        modifier = Modifier.semantics(mergeDescendants = true) {
            liveRegion = LiveRegionMode.Polite
        },
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Icon(
                    imageVector = Icons.Rounded.Warning,
                    contentDescription = stringResource(R.string.cd_credential_warning),
                    tint = palette.warning,
                    modifier = Modifier.size(22.dp),
                )
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = stringResource(R.string.dashboard_credential_degraded_title),
                        style = MaterialTheme.typography.titleMedium,
                        color = palette.ink,
                    )
                    Text(
                        text = message,
                        style = MaterialTheme.typography.bodyMedium,
                        color = palette.inkMuted,
                    )
                }
            }
            OutlinedButton(
                onClick = onOpenSettings,
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 48.dp),
            ) {
                Icon(Icons.Rounded.Settings, contentDescription = null, modifier = Modifier.size(18.dp))
                Spacer(modifier = Modifier.width(6.dp))
                Text(text = stringResource(R.string.action_open_settings))
            }
        }
    }
}

@Composable
internal fun StagedUpdateBannerCard(
    versionName: String?,
    onInstall: () -> Unit,
) {
    val palette = LocalSeraPalette.current
    Card(
        shape = RoundedCornerShape(14.dp),
        colors = CardDefaults.cardColors(containerColor = palette.successWash),
        border = BorderStroke(1.dp, palette.success.copy(alpha = 0.35f)),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Icon(
                    imageVector = Icons.Rounded.SystemUpdate,
                    contentDescription = null,
                    tint = palette.success,
                    modifier = Modifier.size(22.dp),
                )
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = if (!versionName.isNullOrBlank()) {
                            stringResource(R.string.dashboard_update_ready_version, versionName)
                        } else {
                            stringResource(R.string.dashboard_update_staged)
                        },
                        style = MaterialTheme.typography.titleMedium,
                        color = palette.ink,
                    )
                    Text(
                        text = stringResource(R.string.dashboard_update_install_hint),
                        style = MaterialTheme.typography.bodyMedium,
                        color = palette.inkMuted,
                    )
                }
            }
            Button(
                onClick = onInstall,
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 48.dp),
            ) {
                Text(text = stringResource(R.string.action_install_now))
            }
        }
    }
}

@Composable
internal fun SetupChecklistCard(
    settings: NodeSettings,
    permissions: SystemPermissionState,
    onOpenSettings: () -> Unit,
    onRequestBatteryOptimization: () -> Unit,
    onRequestNotificationPermission: () -> Unit,
    onRequestInstallUnknownApps: () -> Unit,
) {
    val palette = LocalSeraPalette.current
    val serverTitle = stringResource(R.string.checklist_server_title)
    val serverSubtitle = stringResource(R.string.checklist_server_subtitle)
    val serverAction = stringResource(R.string.checklist_server_action)
    val batteryTitle = stringResource(R.string.checklist_battery_title)
    val batterySubtitle = stringResource(R.string.checklist_battery_subtitle)
    val batteryAction = stringResource(R.string.checklist_battery_action)
    val notificationsTitle = stringResource(R.string.checklist_notifications_title)
    val notificationsSubtitle = stringResource(R.string.checklist_notifications_subtitle)
    val notificationsAction = stringResource(R.string.checklist_notifications_action)
    val updatesTitle = stringResource(R.string.checklist_updates_title)
    val updatesSubtitle = stringResource(R.string.checklist_updates_subtitle)
    val updatesAction = stringResource(R.string.checklist_updates_action)

    val pendingItems = buildList {
        if (!settings.isConfigured) {
            add(
                ChecklistItem(
                    icon = Icons.Rounded.Tune,
                    title = serverTitle,
                    subtitle = serverSubtitle,
                    actionLabel = serverAction,
                    accentColor = palette.danger,
                    onClick = onOpenSettings,
                ),
            )
        }
        if (!permissions.ignoringBatteryOptimizations) {
            add(
                ChecklistItem(
                    icon = Icons.Rounded.BatteryChargingFull,
                    title = batteryTitle,
                    subtitle = batterySubtitle,
                    actionLabel = batteryAction,
                    accentColor = palette.warning,
                    onClick = onRequestBatteryOptimization,
                ),
            )
        }
        if (!permissions.hasNotificationPermission) {
            add(
                ChecklistItem(
                    icon = Icons.Rounded.NotificationsActive,
                    title = notificationsTitle,
                    subtitle = notificationsSubtitle,
                    actionLabel = notificationsAction,
                    accentColor = palette.accent,
                    onClick = onRequestNotificationPermission,
                ),
            )
        }
        if (!permissions.canInstallUnknownApps) {
            add(
                ChecklistItem(
                    icon = Icons.Rounded.SecurityUpdate,
                    title = updatesTitle,
                    subtitle = updatesSubtitle,
                    actionLabel = updatesAction,
                    accentColor = palette.accent,
                    onClick = onRequestInstallUnknownApps,
                ),
            )
        }
    }

    if (pendingItems.isEmpty()) return

    val totalItems = 4
    val completedCount = totalItems - pendingItems.size
    var expanded by rememberSaveable { mutableStateOf(true) }

    Card(
        shape = RoundedCornerShape(16.dp),
        colors = CardDefaults.cardColors(containerColor = palette.surface),
        border = BorderStroke(1.dp, palette.line),
    ) {
        Column(modifier = Modifier.fillMaxWidth()) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 52.dp)
                    .clickable(
                        role = Role.Button,
                        onClickLabel = stringResource(
                            if (expanded) R.string.checklist_collapse_action else R.string.checklist_expand_action,
                        ),
                    ) { expanded = !expanded }
                    .padding(horizontal = 16.dp, vertical = 12.dp),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Row(
                    modifier = Modifier.weight(1f),
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = stringResource(R.string.checklist_title),
                        style = MaterialTheme.typography.titleMedium,
                        color = palette.ink,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Surface(
                        shape = RoundedCornerShape(999.dp),
                        color = palette.warningWash,
                        border = BorderStroke(1.dp, palette.warning.copy(alpha = 0.35f)),
                    ) {
                        Text(
                            text = stringResource(R.string.checklist_progress, completedCount, totalItems),
                            style = MaterialTheme.typography.labelSmall,
                            color = palette.warning,
                            fontWeight = FontWeight.SemiBold,
                            modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp),
                        )
                    }
                }
                Icon(
                    imageVector = if (expanded) Icons.Rounded.ExpandLess else Icons.Rounded.ExpandMore,
                    contentDescription = stringResource(
                        if (expanded) R.string.checklist_collapse_cd else R.string.checklist_expand_cd,
                    ),
                    tint = palette.inkMuted,
                )
            }

            if (expanded) {
                HorizontalDivider(color = palette.line)
                pendingItems.forEachIndexed { index, item ->
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(min = 56.dp)
                            .clickable(role = Role.Button, onClick = item.onClick)
                            .padding(horizontal = 16.dp, vertical = 10.dp),
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Icon(
                            imageVector = item.icon,
                            contentDescription = null,
                            tint = item.accentColor,
                            modifier = Modifier.size(20.dp),
                        )
                        Column(modifier = Modifier.weight(1f)) {
                            Text(
                                text = item.title,
                                style = MaterialTheme.typography.bodyLarge,
                                color = palette.ink,
                                fontWeight = FontWeight.Medium,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            Text(
                                text = item.subtitle,
                                style = MaterialTheme.typography.bodyMedium,
                                color = palette.inkMuted,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        Text(
                            text = item.actionLabel,
                            style = MaterialTheme.typography.labelMedium,
                            color = palette.accent,
                            fontWeight = FontWeight.SemiBold,
                        )
                    }
                    if (index < pendingItems.lastIndex) {
                        HorizontalDivider(
                            color = palette.line,
                            modifier = Modifier.padding(horizontal = 16.dp),
                        )
                    }
                }
            }
        }
    }
}
