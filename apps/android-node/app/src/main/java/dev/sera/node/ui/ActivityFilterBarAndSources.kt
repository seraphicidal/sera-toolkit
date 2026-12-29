package dev.sera.node.ui

import androidx.annotation.StringRes
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.ContentCopy
import androidx.compose.material.icons.rounded.DeleteSweep
import androidx.compose.material.icons.rounded.Edit
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Search
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.sera.node.R
import dev.sera.node.data.ActivitySyncState
import dev.sera.node.data.TaskActivityStore
import dev.sera.node.ui.theme.LocalSeraPalette

internal enum class ActivityFilter(@StringRes val labelRes: Int) {
    ALL(R.string.activity_filter_all),
    SUCCEEDED(R.string.activity_filter_passed),
    FAILED(R.string.activity_filter_failed),
    RUNNING(R.string.activity_filter_active),
    THIS_NODE(R.string.activity_filter_this_node),
}

@Immutable
internal data class SourceSummary(
    val ip: String,
    val place: String?,
    val countryCode: String?,
    val label: String?,
    val totalCount: Int,
    val succeededCount: Int,
    val failedCount: Int,
    val lastSeenAt: Long,
)

@Composable
internal fun TrackerMetricTile(
    label: String,
    value: String,
    modifier: Modifier = Modifier,
    valueColor: Color = LocalSeraPalette.current.ink,
) {
    val palette = LocalSeraPalette.current
    Surface(
        modifier = modifier,
        shape = RoundedCornerShape(12.dp),
        color = palette.surface,
        border = BorderStroke(1.dp, palette.line),
    ) {
        Column(
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 10.dp),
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
                color = valueColor,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
internal fun SourceChipCard(
    source: SourceSummary,
    selected: Boolean,
    onToggleSelect: () -> Unit,
    onEditLabel: () -> Unit,
) {
    val palette = LocalSeraPalette.current
    val flag = TaskActivityStore.countryCodeToFlag(source.countryCode)
    val headline = when {
        !source.label.isNullOrBlank() -> source.label
        !source.place.isNullOrBlank() -> listOfNotNull(flag, source.place).joinToString(" ")
        else -> source.ip
    }
    val subtitle = when {
        !source.label.isNullOrBlank() && !source.place.isNullOrBlank() ->
            listOfNotNull(flag, source.place).joinToString(" ") + " • ${source.ip}"
        else -> source.ip
    }

    Surface(
        shape = RoundedCornerShape(12.dp),
        color = if (selected) palette.accentWash else palette.surface,
        border = BorderStroke(
            width = if (selected) 1.5.dp else 1.dp,
            color = if (selected) palette.accent else palette.line,
        ),
        modifier = Modifier.clickable(role = Role.Button, onClick = onToggleSelect),
    ) {
        Row(
            modifier = Modifier.padding(start = 12.dp, top = 8.dp, bottom = 8.dp, end = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(
                    text = headline,
                    style = MaterialTheme.typography.labelLarge,
                    color = if (selected) palette.accent else palette.ink,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    text = subtitle,
                    fontFamily = FontFamily.Monospace,
                    fontSize = 11.sp,
                    color = palette.inkMuted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(
                        text = stringResource(R.string.activity_source_ok, source.succeededCount),
                        style = MaterialTheme.typography.labelSmall,
                        color = palette.success,
                    )
                    Text(
                        text = stringResource(R.string.activity_source_fail, source.failedCount),
                        style = MaterialTheme.typography.labelSmall,
                        color = if (source.failedCount > 0) palette.danger else palette.inkFaint,
                    )
                }
            }
            IconButton(
                onClick = onEditLabel,
                modifier = Modifier.size(32.dp),
            ) {
                Icon(
                    imageVector = Icons.Rounded.Edit,
                    contentDescription = stringResource(R.string.cd_label_ip, source.ip),
                    tint = palette.inkMuted,
                    modifier = Modifier.size(15.dp),
                )
            }
        }
    }
}

@Composable
internal fun ActivityControlsBar(
    searchQuery: String,
    onSearchQueryChange: (String) -> Unit,
    selectedFilter: ActivityFilter,
    onSelectFilter: (ActivityFilter) -> Unit,
    isConfigured: Boolean,
    syncState: ActivitySyncState,
    nowMs: Long,
    hasEntries: Boolean,
    hasFilteredEntries: Boolean,
    onRefresh: () -> Unit,
    onCopyFiltered: () -> Unit,
    onRequestClear: () -> Unit,
) {
    val palette = LocalSeraPalette.current
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        OutlinedTextField(
            value = searchQuery,
            onValueChange = onSearchQueryChange,
            placeholder = { Text(stringResource(R.string.activity_search_placeholder)) },
            leadingIcon = {
                Icon(
                    imageVector = Icons.Rounded.Search,
                    contentDescription = null,
                    modifier = Modifier.size(18.dp),
                )
            },
            trailingIcon = {
                if (searchQuery.isNotEmpty()) {
                    IconButton(onClick = { onSearchQueryChange("") }) {
                        Icon(
                            imageVector = Icons.Rounded.Close,
                            contentDescription = stringResource(R.string.cd_clear_search),
                        )
                    }
                }
            },
            singleLine = true,
            keyboardOptions = KeyboardOptions(
                autoCorrectEnabled = false,
                imeAction = ImeAction.Search,
            ),
            modifier = Modifier.fillMaxWidth(),
        )

        Row(
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            ActivityFilter.entries.forEach { filter ->
                FilterChip(
                    selected = selectedFilter == filter,
                    onClick = { onSelectFilter(filter) },
                    label = { Text(stringResource(filter.labelRes)) },
                )
            }
        }

        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(modifier = Modifier.weight(1f)) {
                val syncText = when {
                    !isConfigured -> stringResource(R.string.activity_sync_configure)
                    syncState.isRefreshing -> stringResource(R.string.activity_sync_refreshing)
                    !syncState.serverSupported -> stringResource(R.string.activity_sync_local_only)
                    syncState.lastError != null -> syncState.lastError
                    syncState.lastSyncedAtMs != null ->
                        stringResource(R.string.activity_sync_synced, formatActivityAgeText(nowMs - syncState.lastSyncedAtMs))
                    else -> stringResource(R.string.activity_sync_ready)
                }
                Text(
                    text = syncText,
                    style = MaterialTheme.typography.labelSmall,
                    color = if (syncState.lastError != null || !syncState.serverSupported) {
                        palette.warning
                    } else {
                        palette.inkMuted
                    },
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }

            OutlinedButton(
                onClick = onRefresh,
                enabled = isConfigured && !syncState.isRefreshing,
                modifier = Modifier.heightIn(min = 44.dp),
            ) {
                if (syncState.isRefreshing) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(14.dp),
                        strokeWidth = 2.dp,
                    )
                } else {
                    Icon(Icons.Rounded.Refresh, contentDescription = null, modifier = Modifier.size(16.dp))
                }
                Spacer(modifier = Modifier.width(6.dp))
                Text(stringResource(R.string.action_sync))
            }

            OutlinedButton(
                onClick = onCopyFiltered,
                enabled = hasFilteredEntries,
                modifier = Modifier.heightIn(min = 44.dp),
            ) {
                Icon(Icons.Rounded.ContentCopy, contentDescription = null, modifier = Modifier.size(16.dp))
                Spacer(modifier = Modifier.width(4.dp))
                Text(stringResource(R.string.action_copy))
            }

            IconButton(
                onClick = onRequestClear,
                enabled = hasEntries,
            ) {
                Icon(
                    imageVector = Icons.Rounded.DeleteSweep,
                    contentDescription = stringResource(R.string.cd_clear_tracker),
                    tint = if (hasEntries) palette.danger else palette.inkFaint,
                )
            }
        }
    }
}
