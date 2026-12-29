package dev.sera.node.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Edit
import androidx.compose.material.icons.rounded.ErrorOutline
import androidx.compose.material.icons.rounded.LocationOn
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.sera.node.R
import dev.sera.node.data.TaskActivityStore
import dev.sera.node.model.TaskActivityEntry
import dev.sera.node.ui.theme.LocalSeraPalette
import java.time.Instant
import java.time.format.DateTimeFormatter
import java.util.Locale

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun ActivityEntryCard(
    entry: TaskActivityEntry,
    label: String?,
    nowMs: Long,
    timeFormatter: DateTimeFormatter,
    onEditLabel: () -> Unit,
    onSelectIp: () -> Unit,
) {
    val palette = LocalSeraPalette.current
    val (statusColor, statusBg, statusLabel) = when (entry.status) {
        TaskActivityStore.STATUS_SUCCEEDED ->
            Triple(palette.success, palette.successWash, stringResource(R.string.activity_status_passed))
        TaskActivityStore.STATUS_FAILED ->
            Triple(palette.danger, palette.dangerWash, stringResource(R.string.activity_status_failed))
        TaskActivityStore.STATUS_CANCELLED ->
            Triple(palette.warning, palette.warningWash, stringResource(R.string.activity_status_cancelled))
        else ->
            Triple(palette.accent, palette.accentWash, stringResource(R.string.activity_status_running))
    }
    val flag = TaskActivityStore.countryCodeToFlag(entry.countryCode)
    val unknownLocation = stringResource(R.string.activity_unknown_location)
    val placeDisplay = when {
        flag != null && !entry.place.isNullOrBlank() -> "$flag ${entry.place}"
        !entry.place.isNullOrBlank() -> entry.place
        flag != null -> flag
        else -> unknownLocation
    }
    val kindLabel = stringResource(
        if (entry.kind.equals("job", ignoreCase = true)) R.string.activity_kind_download else R.string.activity_kind_resolve,
    )
    val timeText = remember(entry.createdAt, timeFormatter) {
        timeFormatter.format(Instant.ofEpochMilli(entry.createdAt))
    }
    val ageText = formatActivityAgeText(nowMs - entry.createdAt)
    val durationText = entry.durationMs?.let { formatActivityDuration(it) }

    Card(
        shape = RoundedCornerShape(14.dp),
        colors = CardDefaults.cardColors(containerColor = palette.surface),
        border = BorderStroke(1.dp, palette.line),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Surface(
                    shape = RoundedCornerShape(999.dp),
                    color = statusBg,
                    border = BorderStroke(1.dp, statusColor.copy(alpha = 0.35f)),
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 9.dp, vertical = 3.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(5.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .size(7.dp)
                                .clip(CircleShape)
                                .background(statusColor),
                        )
                        Text(
                            text = statusLabel,
                            style = MaterialTheme.typography.labelSmall,
                            color = statusColor,
                            fontWeight = FontWeight.SemiBold,
                        )
                    }
                }

                Text(
                    text = "$kindLabel • ${entry.provider.uppercase(Locale.US)}",
                    style = MaterialTheme.typography.labelMedium,
                    color = palette.ink,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )

                if (!entry.handledBy.isNullOrBlank()) {
                    Surface(
                        shape = RoundedCornerShape(8.dp),
                        color = palette.sunken,
                        border = BorderStroke(1.dp, palette.line),
                    ) {
                        Text(
                            text = entry.handledBy,
                            style = MaterialTheme.typography.labelSmall,
                            color = palette.inkMuted,
                            maxLines = 1,
                            modifier = Modifier.padding(horizontal = 7.dp, vertical = 2.dp),
                        )
                    }
                }
            }

            Surface(
                shape = RoundedCornerShape(10.dp),
                color = palette.sunken,
                border = BorderStroke(1.dp, palette.line),
                modifier = Modifier
                    .fillMaxWidth()
                    .clickable(role = Role.Button, onClick = onSelectIp),
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(start = 10.dp, top = 8.dp, bottom = 8.dp, end = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.LocationOn,
                        contentDescription = null,
                        tint = palette.accent,
                        modifier = Modifier.size(18.dp),
                    )
                    Column(
                        modifier = Modifier.weight(1f),
                        verticalArrangement = Arrangement.spacedBy(2.dp),
                    ) {
                        FlowRow(
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                            verticalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            if (!label.isNullOrBlank()) {
                                Surface(
                                    shape = RoundedCornerShape(6.dp),
                                    color = palette.accentWash,
                                    border = BorderStroke(1.dp, palette.accent.copy(alpha = 0.3f)),
                                ) {
                                    Text(
                                        text = label,
                                        style = MaterialTheme.typography.labelSmall,
                                        color = palette.accent,
                                        fontWeight = FontWeight.SemiBold,
                                        modifier = Modifier.padding(horizontal = 6.dp, vertical = 1.dp),
                                    )
                                }
                            }
                            Text(
                                text = placeDisplay,
                                style = MaterialTheme.typography.bodyMedium,
                                color = palette.ink,
                                fontWeight = FontWeight.Medium,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        Text(
                            text = entry.ip,
                            fontFamily = FontFamily.Monospace,
                            fontSize = 12.sp,
                            color = palette.inkMuted,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    IconButton(
                        onClick = onEditLabel,
                        modifier = Modifier.size(32.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Edit,
                            contentDescription = stringResource(R.string.cd_edit_nickname, entry.ip),
                            tint = palette.inkMuted,
                            modifier = Modifier.size(16.dp),
                        )
                    }
                }
            }

            if (!entry.targetHost.isNullOrBlank() || !entry.url.isNullOrBlank()) {
                Text(
                    text = entry.url?.takeIf { it.isNotBlank() } ?: entry.targetHost.orEmpty(),
                    style = MaterialTheme.typography.bodyMedium,
                    color = palette.inkMuted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }

            if (entry.status == TaskActivityStore.STATUS_FAILED &&
                (!entry.errorCode.isNullOrBlank() || !entry.errorMessage.isNullOrBlank())
            ) {
                Surface(
                    shape = RoundedCornerShape(10.dp),
                    color = palette.dangerWash,
                    border = BorderStroke(1.dp, palette.danger.copy(alpha = 0.35f)),
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 10.dp, vertical = 8.dp),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalAlignment = Alignment.Top,
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.ErrorOutline,
                            contentDescription = stringResource(R.string.cd_failure_reason),
                            tint = palette.danger,
                            modifier = Modifier
                                .padding(top = 1.dp)
                                .size(16.dp),
                        )
                        val detailText = listOfNotNull(entry.errorCode, entry.errorMessage)
                            .joinToString(" • ")
                        Text(
                            text = detailText,
                            style = MaterialTheme.typography.bodyMedium,
                            color = palette.danger,
                            maxLines = 3,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = "$timeText • $ageText",
                    style = MaterialTheme.typography.labelSmall,
                    color = palette.inkFaint,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (durationText != null) {
                    Text(
                        text = durationText,
                        style = MaterialTheme.typography.labelSmall,
                        color = palette.inkMuted,
                        fontFamily = FontFamily.Monospace,
                    )
                }
            }
        }
    }
}

@Composable
internal fun formatActivityAgeText(ageMs: Long): String {
    val seconds = (ageMs / 1000L).coerceAtLeast(0L)
    return when {
        seconds < 5L -> stringResource(R.string.activity_age_just_now)
        seconds < 60L -> stringResource(R.string.value_seconds_ago, seconds)
        seconds < 3_600L -> stringResource(R.string.value_minutes_ago, seconds / 60L)
        seconds < 86_400L -> stringResource(R.string.value_hours_ago, seconds / 3_600L)
        else -> stringResource(R.string.value_days_ago, seconds / 86_400L)
    }
}

private fun formatActivityDuration(durationMs: Long): String {
    return when {
        durationMs < 1_000L -> "${durationMs}ms"
        durationMs < 60_000L -> String.format(Locale.US, "%.1fs", durationMs / 1000.0)
        else -> {
            val totalSeconds = durationMs / 1000L
            "${totalSeconds / 60L}m ${totalSeconds % 60L}s"
        }
    }
}
