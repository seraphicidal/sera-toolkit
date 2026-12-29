package dev.sera.toolkit.ui.components

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.FilterChip
import androidx.compose.material3.FilterChipDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.sera.toolkit.R
import dev.sera.toolkit.domain.Formatters
import dev.sera.toolkit.domain.SelectionLogic
import dev.sera.toolkit.model.DownloadOption
import dev.sera.toolkit.model.MediaInfo
import dev.sera.toolkit.model.MediaKind
import dev.sera.toolkit.ui.theme.LocalSeraPalette

@Composable
fun KindSelectorRow(
    info: MediaInfo,
    availableKinds: List<MediaKind>,
    selectedKind: MediaKind,
    onSelectKind: (MediaKind) -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
) {
    if (availableKinds.size <= 1) return
    val palette = LocalSeraPalette.current
    Column(
        modifier = modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Text(
            text = stringResource(R.string.picker_format_heading).uppercase(),
            style = MaterialTheme.typography.labelMedium,
            color = palette.inkFaint,
        )
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            availableKinds.forEach { candidate ->
                val isSelected = candidate == selectedKind
                FilterChip(
                    selected = isSelected,
                    enabled = enabled,
                    onClick = { onSelectKind(candidate) },
                    label = {
                        Text(text = SelectionLogic.kindDisplayLabel(info, candidate))
                    },
                    leadingIcon = {
                        Icon(
                            imageVector = kindIcon(candidate),
                            contentDescription = null,
                            modifier = Modifier.size(16.dp),
                        )
                    },
                    colors = FilterChipDefaults.filterChipColors(
                        selectedContainerColor = palette.accentWash,
                        selectedLabelColor = palette.accent,
                        selectedLeadingIconColor = palette.accent,
                    ),
                )
            }
        }
    }
}

private data class QualityOptionRowModel(
    val label: String,
    val option: DownloadOption?,
    val sizeBytes: Long?,
    val approximate: Boolean,
    val badges: List<String>,
)

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun QualityOptionList(
    info: MediaInfo,
    kind: MediaKind,
    selectedIds: Set<String>,
    selectedLabel: String?,
    onSelectLabel: (String) -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
) {
    val palette = LocalSeraPalette.current
    val effectiveIds = remember(info.items, selectedIds) {
        if (selectedIds.isEmpty()) info.items.map { it.id }.toSet() else selectedIds
    }
    val labels = remember(info, kind, effectiveIds) {
        SelectionLogic.qualityLabels(info, kind, effectiveIds)
    }
    if (labels.isEmpty()) return

    val preferredLabel = remember(info, kind, effectiveIds) {
        SelectionLogic.preferredLabelForKind(info, kind, effectiveIds)
    }
    val activeLabel = selectedLabel?.takeIf { it in labels }
        ?: preferredLabel
        ?: labels.first()

    val rows = remember(info.items, effectiveIds, kind, labels) {
        val selectedItems = info.items.filter { it.id in effectiveIds }
        val byItemKindLabel = HashMap<Triple<String, MediaKind, String>, DownloadOption>()
        val defaultByItem = HashMap<String, DownloadOption>()
        val firstOptionByLabel = HashMap<String, DownloadOption>()

        for (item in selectedItems) {
            val kindOptions = SelectionLogic.optionsOfKind(item, kind)
            val fallback = kindOptions.firstOrNull { it.recommended }
                ?: kindOptions.firstOrNull()
                ?: item.options.firstOrNull { it.recommended }
                ?: item.options.firstOrNull()
            if (fallback != null) {
                defaultByItem[item.id] = fallback
            }
            for (option in kindOptions) {
                byItemKindLabel.putIfAbsent(Triple(item.id, kind, option.label), option)
                firstOptionByLabel.putIfAbsent(option.label, option)
            }
        }

        val multiItem = effectiveIds.size > 1
        labels.map { candidate ->
            val option = firstOptionByLabel[candidate]
            val sizeBytes: Long?
            val approximate: Boolean
            if (multiItem) {
                var total = 0L
                var everySizeKnown = true
                var anyApprox = false
                var matchedCount = 0
                for (item in selectedItems) {
                    val chosen = byItemKindLabel[Triple(item.id, kind, candidate)]
                        ?: defaultByItem[item.id]
                        ?: continue
                    matchedCount += 1
                    val bytes = chosen.filesizeBytes
                    if (bytes == null) {
                        everySizeKnown = false
                    } else {
                        total += bytes
                    }
                    if (chosen.filesizeIsApproximate == true) {
                        anyApprox = true
                    }
                }
                sizeBytes = if (everySizeKnown && matchedCount > 0) total else null
                approximate = anyApprox
            } else {
                sizeBytes = option?.filesizeBytes
                approximate = option?.filesizeIsApproximate == true
            }
            QualityOptionRowModel(
                label = candidate,
                option = option,
                sizeBytes = sizeBytes,
                approximate = approximate,
                badges = option?.let { Formatters.optionBadges(it) }.orEmpty(),
            )
        }
    }

    Column(
        modifier = modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(
            text = stringResource(R.string.picker_quality_heading).uppercase(),
            style = MaterialTheme.typography.labelMedium,
            color = palette.inkFaint,
        )
        rows.forEach { row ->
            QualityOptionCard(
                label = row.label,
                option = row.option,
                sizeBytes = row.sizeBytes,
                approximate = row.approximate,
                badges = row.badges,
                selected = row.label == activeLabel,
                enabled = enabled,
                onClick = { onSelectLabel(row.label) },
            )
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun QualityOptionCard(
    label: String,
    option: DownloadOption?,
    sizeBytes: Long?,
    approximate: Boolean,
    badges: List<String>,
    selected: Boolean,
    enabled: Boolean,
    onClick: () -> Unit,
) {
    val palette = LocalSeraPalette.current
    val sizeText = remember(sizeBytes, approximate) {
        val formatted = Formatters.formatBytes(sizeBytes)
        if (formatted.isEmpty()) "" else if (approximate) "~$formatted" else formatted
    }

    Surface(
        modifier = Modifier
            .fillMaxWidth()
            .alpha(if (enabled) 1f else 0.55f)
            .clip(RoundedCornerShape(12.dp))
            .clickable(enabled = enabled, onClick = onClick),
        shape = RoundedCornerShape(12.dp),
        color = if (selected) palette.accentWash else palette.surface,
        border = BorderStroke(
            width = if (selected) 1.5.dp else 1.dp,
            color = if (selected) palette.accent else palette.line,
        ),
    ) {
        Column(
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Row(
                    modifier = Modifier.weight(1f),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Text(
                        text = label,
                        style = MaterialTheme.typography.bodyLarge,
                        fontWeight = FontWeight.Medium,
                        color = palette.ink,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    if (option?.recommended == true) {
                        Surface(
                            shape = RoundedCornerShape(6.dp),
                            color = palette.accent.copy(alpha = 0.14f),
                        ) {
                            Text(
                                text = stringResource(R.string.picker_recommended_badge),
                                style = MaterialTheme.typography.labelSmall,
                                color = palette.accent,
                                modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
                            )
                        }
                    }
                }
                if (sizeText.isNotEmpty()) {
                    Spacer(modifier = Modifier.width(8.dp))
                    Text(
                        text = sizeText,
                        style = MaterialTheme.typography.bodyMedium,
                        color = palette.inkMuted,
                    )
                }
            }

            if (option != null || badges.isNotEmpty()) {
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    if (option != null && option.container.isNotBlank()) {
                        BadgeChip(
                            text = option.container.uppercase(),
                            accented = false,
                        )
                    }
                    badges.forEach { badge ->
                        BadgeChip(text = badge, accented = true)
                    }
                }
            }

            if (option != null && (!option.detail.isNullOrBlank() || option.requiresConversion)) {
                val note = listOfNotNull(
                    option.detail?.takeIf { it.isNotBlank() },
                    if (option.requiresConversion) stringResource(R.string.picker_converted_note) else null,
                ).joinToString(" · ")
                if (note.isNotEmpty()) {
                    Text(
                        text = note,
                        style = MaterialTheme.typography.labelSmall,
                        color = palette.inkFaint,
                    )
                }
            }
        }
    }
}

@Composable
private fun BadgeChip(text: String, accented: Boolean) {
    val palette = LocalSeraPalette.current
    Surface(
        shape = RoundedCornerShape(6.dp),
        color = if (accented) palette.surface else palette.sunken,
        border = BorderStroke(
            1.dp,
            if (accented) palette.accent.copy(alpha = 0.3f) else palette.line,
        ),
    ) {
        Text(
            text = text,
            style = MaterialTheme.typography.labelSmall,
            color = if (accented) palette.accent else palette.inkMuted,
            modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
        )
    }
}
