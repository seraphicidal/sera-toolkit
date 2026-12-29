package dev.sera.node.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.ContentCopy
import androidx.compose.material.icons.rounded.DeleteSweep
import androidx.compose.material.icons.rounded.Edit
import androidx.compose.material.icons.rounded.ErrorOutline
import androidx.compose.material.icons.rounded.LocationOn
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Search
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import dev.sera.node.data.ActivitySyncState
import dev.sera.node.data.TaskActivityStore
import dev.sera.node.model.TaskActivityEntry
import dev.sera.node.ui.theme.LocalSeraPalette
import kotlinx.coroutines.delay
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

private enum class ActivityFilter(val label: String) {
    ALL("All"),
    SUCCEEDED("Passed"),
    FAILED("Failed"),
    RUNNING("Active"),
    THIS_NODE("This Node"),
}

private data class SourceSummary(
    val ip: String,
    val place: String?,
    val countryCode: String?,
    val label: String?,
    val totalCount: Int,
    val succeededCount: Int,
    val failedCount: Int,
    val lastSeenAt: Long,
)

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun ActivityScreen(
    entries: List<TaskActivityEntry>,
    ipLabels: Map<String, String>,
    syncState: ActivitySyncState,
    currentNodeId: String,
    isConfigured: Boolean,
    onRefresh: () -> Unit,
    onSetIpLabel: (ip: String, label: String) -> Unit,
    onCopyActivity: (String) -> Unit,
    onClearActivity: () -> Unit,
) {
    val palette = LocalSeraPalette.current
    var selectedFilterName by rememberSaveable { mutableStateOf(ActivityFilter.ALL.name) }
    val selectedFilter = ActivityFilter.entries.firstOrNull { it.name == selectedFilterName } ?: ActivityFilter.ALL
    var selectedSourceIp by rememberSaveable { mutableStateOf<String?>(null) }
    var searchQuery by rememberSaveable { mutableStateOf("") }
    var editingLabelIp by rememberSaveable { mutableStateOf<String?>(null) }
    var editingLabelDraft by rememberSaveable { mutableStateOf("") }
    var showClearConfirm by rememberSaveable { mutableStateOf(false) }

    val lifecycleOwner = LocalLifecycleOwner.current
    var nowMs by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(lifecycleOwner, entries.size, syncState.lastSyncedAtMs) {
        lifecycleOwner.repeatOnLifecycle(Lifecycle.State.STARTED) {
            while (true) {
                nowMs = System.currentTimeMillis()
                delay(15_000L)
            }
        }
    }

    val sources = remember(entries, ipLabels) {
        val grouped = LinkedHashMap<String, MutableList<TaskActivityEntry>>()
        for (entry in entries) {
            val ipKey = entry.ip.trim().ifEmpty { "Unknown" }
            grouped.getOrPut(ipKey) { mutableListOf() }.add(entry)
        }
        grouped.map { (ip, items) ->
            val withPlace = items.firstOrNull { !it.place.isNullOrBlank() }
            SourceSummary(
                ip = ip,
                place = withPlace?.place,
                countryCode = withPlace?.countryCode ?: items.firstNotNullOfOrNull { it.countryCode },
                label = ipLabels[ip],
                totalCount = items.size,
                succeededCount = items.count { it.status == TaskActivityStore.STATUS_SUCCEEDED },
                failedCount = items.count { it.status == TaskActivityStore.STATUS_FAILED },
                lastSeenAt = items.maxOfOrNull { it.updatedAt } ?: 0L,
            )
        }.sortedByDescending { it.lastSeenAt }
    }

    val activeSourceFilter = remember(selectedSourceIp, sources) {
        selectedSourceIp?.takeIf { candidate -> sources.any { it.ip == candidate } }
    }

    val trimmedQuery = searchQuery.trim()
    val filtered = remember(entries, ipLabels, selectedFilter, activeSourceFilter, trimmedQuery, currentNodeId) {
        entries.filter { entry ->
            val matchesFilter = when (selectedFilter) {
                ActivityFilter.ALL -> true
                ActivityFilter.SUCCEEDED -> entry.status == TaskActivityStore.STATUS_SUCCEEDED
                ActivityFilter.FAILED -> entry.status == TaskActivityStore.STATUS_FAILED
                ActivityFilter.RUNNING -> entry.status == TaskActivityStore.STATUS_RUNNING
                ActivityFilter.THIS_NODE ->
                    currentNodeId.isNotBlank() && entry.handledBy.equals(currentNodeId, ignoreCase = true)
            }
            if (!matchesFilter) return@filter false
            if (activeSourceFilter != null && !entry.ip.equals(activeSourceFilter, ignoreCase = true)) {
                return@filter false
            }
            if (trimmedQuery.isEmpty()) return@filter true
            val label = ipLabels[entry.ip].orEmpty()
            entry.ip.contains(trimmedQuery, ignoreCase = true) ||
                entry.place.orEmpty().contains(trimmedQuery, ignoreCase = true) ||
                entry.countryCode.orEmpty().contains(trimmedQuery, ignoreCase = true) ||
                label.contains(trimmedQuery, ignoreCase = true) ||
                entry.provider.contains(trimmedQuery, ignoreCase = true) ||
                entry.targetHost.orEmpty().contains(trimmedQuery, ignoreCase = true) ||
                entry.handledBy.orEmpty().contains(trimmedQuery, ignoreCase = true) ||
                entry.errorCode.orEmpty().contains(trimmedQuery, ignoreCase = true) ||
                entry.errorMessage.orEmpty().contains(trimmedQuery, ignoreCase = true)
        }
    }

    val totalCount = entries.size
    val passedCount = remember(entries) { entries.count { it.status == TaskActivityStore.STATUS_SUCCEEDED } }
    val failedCount = remember(entries) { entries.count { it.status == TaskActivityStore.STATUS_FAILED } }
    val locale = Locale.getDefault()
    val timeFormatter = remember(locale) {
        DateTimeFormatter.ofPattern("MMM d, HH:mm:ss", locale).withZone(ZoneId.systemDefault())
    }

    editingLabelIp?.let { targetIp ->
        AlertDialog(
            onDismissRequest = { editingLabelIp = null },
            title = { Text("Label IP Source") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        text = targetIp,
                        fontFamily = FontFamily.Monospace,
                        style = MaterialTheme.typography.bodyMedium,
                        color = palette.inkMuted,
                    )
                    OutlinedTextField(
                        value = editingLabelDraft,
                        onValueChange = { editingLabelDraft = it.take(64) },
                        label = { Text("Nickname (leave blank to clear)") },
                        placeholder = { Text("e.g. Home, Alex, Phone") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            },
            confirmButton = {
                Button(
                    onClick = {
                        onSetIpLabel(targetIp, editingLabelDraft)
                        editingLabelIp = null
                    },
                ) {
                    Text("Save")
                }
            },
            dismissButton = {
                TextButton(onClick = { editingLabelIp = null }) {
                    Text("Cancel")
                }
            },
        )
    }

    if (showClearConfirm) {
        AlertDialog(
            onDismissRequest = { showClearConfirm = false },
            title = { Text("Clear Request Tracker?") },
            text = {
                Text(
                    text = "This removes tracked request history from this device and the SERA server. Saved IP nicknames are kept.",
                    style = MaterialTheme.typography.bodyMedium,
                )
            },
            confirmButton = {
                Button(
                    onClick = {
                        showClearConfirm = false
                        onClearActivity()
                    },
                ) {
                    Text("Clear")
                }
            },
            dismissButton = {
                TextButton(onClick = { showClearConfirm = false }) {
                    Text("Cancel")
                }
            },
        )
    }

    LazyColumn(
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(16.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        item(key = "summary_metrics") {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                TrackerMetricTile(label = "Requests", value = totalCount.toString(), modifier = Modifier.weight(1f))
                TrackerMetricTile(
                    label = "Passed",
                    value = passedCount.toString(),
                    valueColor = palette.success,
                    modifier = Modifier.weight(1f),
                )
                TrackerMetricTile(
                    label = "Failed",
                    value = failedCount.toString(),
                    valueColor = if (failedCount > 0) palette.danger else palette.ink,
                    modifier = Modifier.weight(1f),
                )
                TrackerMetricTile(
                    label = "Sources",
                    value = sources.size.toString(),
                    valueColor = palette.accent,
                    modifier = Modifier.weight(1f),
                )
            }
        }

        if (sources.isNotEmpty()) {
            item(key = "sources_strip") {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            text = "Users / Sources",
                            style = MaterialTheme.typography.labelMedium,
                            color = palette.inkMuted,
                        )
                        if (activeSourceFilter != null) {
                            TextButton(onClick = { selectedSourceIp = null }) {
                                Text("Show all sources")
                            }
                        }
                    }
                    LazyRow(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        items(sources, key = { it.ip }) { source ->
                            SourceChipCard(
                                source = source,
                                selected = activeSourceFilter == source.ip,
                                onToggleSelect = {
                                    selectedSourceIp = if (activeSourceFilter == source.ip) null else source.ip
                                },
                                onEditLabel = {
                                    editingLabelIp = source.ip
                                    editingLabelDraft = source.label.orEmpty()
                                },
                            )
                        }
                    }
                }
            }
        }

        item(key = "controls") {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedTextField(
                    value = searchQuery,
                    onValueChange = { searchQuery = it },
                    placeholder = { Text("Search IP, place, nickname, site, or error") },
                    leadingIcon = {
                        Icon(
                            imageVector = Icons.Rounded.Search,
                            contentDescription = null,
                            modifier = Modifier.size(18.dp),
                        )
                    },
                    trailingIcon = {
                        if (searchQuery.isNotEmpty()) {
                            IconButton(onClick = { searchQuery = "" }) {
                                Icon(imageVector = Icons.Rounded.Close, contentDescription = "Clear search")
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
                            onClick = { selectedFilterName = filter.name },
                            label = { Text(filter.label) },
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
                            !isConfigured -> "Configure server to sync all-node activity"
                            syncState.isRefreshing -> "Syncing with server..."
                            !syncState.serverSupported -> "Local node only (update server for all tasks)"
                            syncState.lastError != null -> syncState.lastError
                            syncState.lastSyncedAtMs != null ->
                                "Synced ${formatActivityAge(nowMs - syncState.lastSyncedAtMs)}"
                            else -> "Ready to sync"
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
                        Text("Sync")
                    }

                    OutlinedButton(
                        onClick = {
                            onCopyActivity(TaskActivityStore.exportText(filtered, ipLabels))
                        },
                        enabled = filtered.isNotEmpty(),
                        modifier = Modifier.heightIn(min = 44.dp),
                    ) {
                        Icon(Icons.Rounded.ContentCopy, contentDescription = null, modifier = Modifier.size(16.dp))
                        Spacer(modifier = Modifier.width(4.dp))
                        Text("Copy")
                    }

                    IconButton(
                        onClick = { showClearConfirm = true },
                        enabled = entries.isNotEmpty(),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.DeleteSweep,
                            contentDescription = "Clear tracker history",
                            tint = if (entries.isNotEmpty()) palette.danger else palette.inkFaint,
                        )
                    }
                }
            }
        }

        if (filtered.isEmpty()) {
            item(key = "empty_state") {
                Surface(
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(14.dp),
                    color = palette.surface,
                    border = BorderStroke(1.dp, palette.line),
                ) {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(24.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Text(
                            text = if (entries.isEmpty()) {
                                "No tracked requests yet"
                            } else {
                                "No requests match this filter"
                            },
                            style = MaterialTheme.typography.titleMedium,
                            color = palette.ink,
                        )
                        Text(
                            text = if (entries.isEmpty()) {
                                "Resolve and download requests with their IP, location, and outcome will appear here automatically."
                            } else {
                                "Try clearing the search query or source filter."
                            },
                            style = MaterialTheme.typography.bodyMedium,
                            color = palette.inkMuted,
                        )
                    }
                }
            }
        } else {
            items(filtered, key = { it.id }) { entry ->
                ActivityEntryCard(
                    entry = entry,
                    label = ipLabels[entry.ip],
                    nowMs = nowMs,
                    timeFormatter = timeFormatter,
                    onEditLabel = {
                        editingLabelIp = entry.ip
                        editingLabelDraft = ipLabels[entry.ip].orEmpty()
                    },
                    onSelectIp = {
                        selectedSourceIp = if (activeSourceFilter == entry.ip) null else entry.ip
                    },
                )
            }
        }
    }
}

@Composable
private fun TrackerMetricTile(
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
private fun SourceChipCard(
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
                        text = "${source.succeededCount} ok",
                        style = MaterialTheme.typography.labelSmall,
                        color = palette.success,
                    )
                    Text(
                        text = "${source.failedCount} fail",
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
                    contentDescription = "Label ${source.ip}",
                    tint = palette.inkMuted,
                    modifier = Modifier.size(15.dp),
                )
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ActivityEntryCard(
    entry: TaskActivityEntry,
    label: String?,
    nowMs: Long,
    timeFormatter: DateTimeFormatter,
    onEditLabel: () -> Unit,
    onSelectIp: () -> Unit,
) {
    val palette = LocalSeraPalette.current
    val (statusColor, statusBg, statusLabel) = when (entry.status) {
        TaskActivityStore.STATUS_SUCCEEDED -> Triple(palette.success, palette.successWash, "Passed")
        TaskActivityStore.STATUS_FAILED -> Triple(palette.danger, palette.dangerWash, "Failed")
        TaskActivityStore.STATUS_CANCELLED -> Triple(palette.warning, palette.warningWash, "Cancelled")
        else -> Triple(palette.accent, palette.accentWash, "Running")
    }
    val flag = TaskActivityStore.countryCodeToFlag(entry.countryCode)
    val placeDisplay = when {
        flag != null && !entry.place.isNullOrBlank() -> "$flag ${entry.place}"
        !entry.place.isNullOrBlank() -> entry.place
        flag != null -> flag
        else -> "Unknown location"
    }
    val kindLabel = if (entry.kind.equals("job", ignoreCase = true)) "DOWNLOAD" else "RESOLVE"
    val timeText = remember(entry.createdAt, timeFormatter) {
        timeFormatter.format(Instant.ofEpochMilli(entry.createdAt))
    }
    val ageText = formatActivityAge(nowMs - entry.createdAt)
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
                            contentDescription = "Edit nickname for ${entry.ip}",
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
                            contentDescription = "Failure reason",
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

private fun formatActivityAge(ageMs: Long): String {
    val seconds = (ageMs / 1000L).coerceAtLeast(0L)
    return when {
        seconds < 5L -> "just now"
        seconds < 60L -> "${seconds}s ago"
        seconds < 3_600L -> "${seconds / 60L}m ago"
        seconds < 86_400L -> "${seconds / 3_600L}h ago"
        else -> "${seconds / 86_400L}d ago"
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
