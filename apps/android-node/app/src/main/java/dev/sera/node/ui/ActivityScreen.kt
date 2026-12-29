package dev.sera.node.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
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
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import dev.sera.node.R
import dev.sera.node.data.ActivitySyncState
import dev.sera.node.data.TaskActivityStore
import dev.sera.node.model.TaskActivityEntry
import dev.sera.node.ui.theme.LocalSeraPalette
import kotlinx.coroutines.delay
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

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
            title = { Text(stringResource(R.string.activity_label_dialog_title)) },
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
                        label = { Text(stringResource(R.string.activity_label_field)) },
                        placeholder = { Text(stringResource(R.string.activity_label_placeholder)) },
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
                    Text(stringResource(R.string.action_save))
                }
            },
            dismissButton = {
                TextButton(onClick = { editingLabelIp = null }) {
                    Text(stringResource(R.string.action_cancel))
                }
            },
        )
    }

    if (showClearConfirm) {
        AlertDialog(
            onDismissRequest = { showClearConfirm = false },
            title = { Text(stringResource(R.string.activity_clear_dialog_title)) },
            text = {
                Text(
                    text = stringResource(R.string.activity_clear_dialog_body),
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
                    Text(stringResource(R.string.action_clear))
                }
            },
            dismissButton = {
                TextButton(onClick = { showClearConfirm = false }) {
                    Text(stringResource(R.string.action_cancel))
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
                TrackerMetricTile(
                    label = stringResource(R.string.activity_metric_requests),
                    value = totalCount.toString(),
                    modifier = Modifier.weight(1f),
                )
                TrackerMetricTile(
                    label = stringResource(R.string.activity_metric_passed),
                    value = passedCount.toString(),
                    valueColor = palette.success,
                    modifier = Modifier.weight(1f),
                )
                TrackerMetricTile(
                    label = stringResource(R.string.activity_metric_failed),
                    value = failedCount.toString(),
                    valueColor = if (failedCount > 0) palette.danger else palette.ink,
                    modifier = Modifier.weight(1f),
                )
                TrackerMetricTile(
                    label = stringResource(R.string.activity_metric_sources),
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
                            text = stringResource(R.string.activity_sources_heading),
                            style = MaterialTheme.typography.labelMedium,
                            color = palette.inkMuted,
                        )
                        if (activeSourceFilter != null) {
                            TextButton(onClick = { selectedSourceIp = null }) {
                                Text(stringResource(R.string.activity_show_all_sources))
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
            ActivityControlsBar(
                searchQuery = searchQuery,
                onSearchQueryChange = { searchQuery = it },
                selectedFilter = selectedFilter,
                onSelectFilter = { selectedFilterName = it.name },
                isConfigured = isConfigured,
                syncState = syncState,
                nowMs = nowMs,
                hasEntries = entries.isNotEmpty(),
                hasFilteredEntries = filtered.isNotEmpty(),
                onRefresh = onRefresh,
                onCopyFiltered = {
                    onCopyActivity(TaskActivityStore.exportText(filtered, ipLabels))
                },
                onRequestClear = { showClearConfirm = true },
            )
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
                            text = stringResource(
                                if (entries.isEmpty()) R.string.activity_empty_title else R.string.activity_empty_filtered_title,
                            ),
                            style = MaterialTheme.typography.titleMedium,
                            color = palette.ink,
                        )
                        Text(
                            text = stringResource(
                                if (entries.isEmpty()) R.string.activity_empty_subtitle else R.string.activity_empty_filtered_subtitle,
                            ),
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
