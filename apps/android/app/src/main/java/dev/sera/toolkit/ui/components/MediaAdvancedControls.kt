package dev.sera.toolkit.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.ExpandLess
import androidx.compose.material.icons.rounded.ExpandMore
import androidx.compose.material3.Checkbox
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ExposedDropdownMenuBox
import androidx.compose.material3.ExposedDropdownMenuDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.MenuAnchorType
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.sera.toolkit.R
import dev.sera.toolkit.domain.Formatters
import dev.sera.toolkit.domain.SelectionLogic
import dev.sera.toolkit.domain.SubtitleChoices
import dev.sera.toolkit.domain.TrimSummary
import dev.sera.toolkit.domain.TrimValidator
import dev.sera.toolkit.model.MAX_FILENAME_LENGTH
import dev.sera.toolkit.model.PackagingMode
import dev.sera.toolkit.model.SubtitleFormat
import dev.sera.toolkit.ui.theme.LocalSeraPalette

@Composable
fun PackagingSelector(
    packaging: PackagingMode,
    onPackagingChange: (PackagingMode) -> Unit,
    modifier: Modifier = Modifier,
) {
    val palette = LocalSeraPalette.current
    Column(
        modifier = modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Text(
            text = stringResource(R.string.picker_packaging_heading).uppercase(),
            style = MaterialTheme.typography.labelMedium,
            color = palette.inkFaint,
        )
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(12.dp))
                .background(palette.sunken)
                .padding(4.dp),
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            PackagingMode.entries.forEach { mode ->
                val selected = packaging == mode
                val label = when (mode) {
                    PackagingMode.AUTO -> stringResource(R.string.picker_packaging_auto)
                    PackagingMode.ZIP -> stringResource(R.string.picker_packaging_zip)
                    PackagingMode.INDIVIDUAL -> stringResource(R.string.picker_packaging_individual)
                }
                Surface(
                    modifier = Modifier
                        .weight(1f)
                        .clip(RoundedCornerShape(8.dp))
                        .clickable { onPackagingChange(mode) },
                    shape = RoundedCornerShape(8.dp),
                    color = if (selected) palette.surface else palette.sunken,
                    shadowElevation = if (selected) 1.dp else 0.dp,
                ) {
                    Box(
                        modifier = Modifier.padding(horizontal = 6.dp, vertical = 8.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            text = label,
                            style = MaterialTheme.typography.labelMedium,
                            color = if (selected) palette.ink else palette.inkMuted,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SubtitleOptionsSection(
    choices: SubtitleChoices,
    selectedTrackValue: String,
    selectedFormat: SubtitleFormat,
    onlySubtitles: Boolean,
    disabledByTrim: Boolean,
    onTrackChange: (String) -> Unit,
    onFormatChange: (SubtitleFormat) -> Unit,
    onOnlyChange: (Boolean) -> Unit,
    modifier: Modifier = Modifier,
) {
    val palette = LocalSeraPalette.current
    var expanded by rememberSaveable { mutableStateOf(false) }
    val selectedTrack = choices.tracks.firstOrNull { SelectionLogic.trackValue(it) == selectedTrackValue }
    val displayLabel = if (disabledByTrim || selectedTrack == null) {
        stringResource(R.string.picker_subtitles_none)
    } else {
        selectedTrack.label
    }

    val formats = remember(choices.canEmbed) {
        buildList {
            if (choices.canEmbed) add(SubtitleFormat.EMBED)
            add(SubtitleFormat.SRT)
            add(SubtitleFormat.VTT)
        }
    }

    Column(
        modifier = modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(
            text = stringResource(R.string.picker_subtitles_heading).uppercase(),
            style = MaterialTheme.typography.labelMedium,
            color = palette.inkFaint,
        )

        ExposedDropdownMenuBox(
            expanded = expanded && !disabledByTrim,
            onExpandedChange = { if (!disabledByTrim) expanded = !expanded },
        ) {
            OutlinedTextField(
                value = displayLabel,
                onValueChange = {},
                readOnly = true,
                enabled = !disabledByTrim,
                trailingIcon = { ExposedDropdownMenuDefaults.TrailingIcon(expanded = expanded) },
                shape = RoundedCornerShape(12.dp),
                modifier = Modifier
                    .fillMaxWidth()
                    .menuAnchor(MenuAnchorType.PrimaryNotEditable),
            )
            ExposedDropdownMenu(
                expanded = expanded && !disabledByTrim,
                onDismissRequest = { expanded = false },
            ) {
                DropdownMenuItem(
                    text = { Text(text = stringResource(R.string.picker_subtitles_none)) },
                    onClick = {
                        onTrackChange("")
                        expanded = false
                    },
                )
                choices.tracks.forEach { track ->
                    val value = SelectionLogic.trackValue(track)
                    DropdownMenuItem(
                        text = { Text(text = track.label) },
                        onClick = {
                            onTrackChange(value)
                            expanded = false
                        },
                    )
                }
            }
        }

        if (disabledByTrim) {
            Text(
                text = stringResource(R.string.picker_subtitles_disabled_trim),
                style = MaterialTheme.typography.labelSmall,
                color = palette.inkFaint,
            )
        } else if (selectedTrack != null) {
            val effectiveFormat = if (selectedFormat == SubtitleFormat.EMBED && !choices.canEmbed) {
                SubtitleFormat.SRT
            } else {
                selectedFormat
            }
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(12.dp))
                    .background(palette.sunken)
                    .padding(4.dp),
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                formats.forEach { fmt ->
                    val isSelected = effectiveFormat == fmt
                    val fmtLabel = when (fmt) {
                        SubtitleFormat.EMBED -> stringResource(R.string.picker_subtitles_embed)
                        SubtitleFormat.SRT -> stringResource(R.string.picker_subtitles_srt)
                        SubtitleFormat.VTT -> stringResource(R.string.picker_subtitles_vtt)
                    }
                    Surface(
                        modifier = Modifier
                            .weight(1f)
                            .clip(RoundedCornerShape(8.dp))
                            .clickable { onFormatChange(fmt) },
                        shape = RoundedCornerShape(8.dp),
                        color = if (isSelected) palette.surface else palette.sunken,
                    ) {
                        Box(
                            modifier = Modifier.padding(horizontal = 6.dp, vertical = 8.dp),
                            contentAlignment = Alignment.Center,
                        ) {
                            Text(
                                text = fmtLabel,
                                style = MaterialTheme.typography.labelMedium,
                                color = if (isSelected) palette.ink else palette.inkMuted,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                }
            }

            if (effectiveFormat != SubtitleFormat.EMBED) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    modifier = Modifier
                        .fillMaxWidth()
                        .clickable { onOnlyChange(!onlySubtitles) },
                ) {
                    Checkbox(
                        checked = onlySubtitles,
                        onCheckedChange = onOnlyChange,
                    )
                    Text(
                        text = stringResource(R.string.picker_subtitles_only),
                        style = MaterialTheme.typography.bodyMedium,
                        color = palette.inkMuted,
                    )
                }
            }
        }
    }
}

@Composable
fun AdvancedOptionsSection(
    expanded: Boolean,
    onToggleExpanded: () -> Unit,
    filename: String,
    onFilenameChange: (String) -> Unit,
    multipleItems: Boolean,
    packaging: PackagingMode,
    onPackagingChange: (PackagingMode) -> Unit,
    canTrim: Boolean,
    trimStart: String,
    trimEnd: String,
    trimSummary: TrimSummary,
    durationSeconds: Double?,
    trimDisabledBySubtitles: Boolean,
    onTrimStartChange: (String) -> Unit,
    onTrimEndChange: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val palette = LocalSeraPalette.current
    val isExpanded = expanded || trimSummary is TrimSummary.Invalid

    Column(modifier = modifier.fillMaxWidth()) {
        HorizontalDivider(color = palette.line)
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .clickable(enabled = trimSummary !is TrimSummary.Invalid, onClick = onToggleExpanded)
                .padding(vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Icon(
                imageVector = if (isExpanded) Icons.Rounded.ExpandLess else Icons.Rounded.ExpandMore,
                contentDescription = null,
                tint = palette.inkMuted,
                modifier = Modifier.size(18.dp),
            )
            Text(
                text = stringResource(R.string.picker_more_options),
                style = MaterialTheme.typography.bodyMedium,
                fontWeight = FontWeight.Medium,
                color = palette.inkMuted,
            )
        }

        if (isExpanded) {
            Column(
                modifier = Modifier.padding(top = 4.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(
                        text = stringResource(R.string.picker_filename_label).uppercase(),
                        style = MaterialTheme.typography.labelMedium,
                        color = palette.inkFaint,
                    )
                    OutlinedTextField(
                        value = filename,
                        onValueChange = { if (it.length <= MAX_FILENAME_LENGTH) onFilenameChange(it) },
                        singleLine = true,
                        placeholder = { Text(text = stringResource(R.string.picker_filename_placeholder)) },
                        shape = RoundedCornerShape(12.dp),
                        modifier = Modifier.fillMaxWidth(),
                    )
                }

                if (canTrim) {
                    val isInvalid = !trimDisabledBySubtitles && trimSummary is TrimSummary.Invalid
                    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text(
                            text = stringResource(R.string.picker_trim_heading).uppercase(),
                            style = MaterialTheme.typography.labelMedium,
                            color = palette.inkFaint,
                        )
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            OutlinedTextField(
                                value = trimStart,
                                onValueChange = { if (it.length <= 9) onTrimStartChange(it) },
                                enabled = !trimDisabledBySubtitles,
                                isError = isInvalid,
                                singleLine = true,
                                label = { Text(text = stringResource(R.string.picker_trim_start)) },
                                placeholder = { Text(text = "0:00") },
                                shape = RoundedCornerShape(12.dp),
                                modifier = Modifier.weight(1f),
                            )
                            OutlinedTextField(
                                value = trimEnd,
                                onValueChange = { if (it.length <= 9) onTrimEndChange(it) },
                                enabled = !trimDisabledBySubtitles,
                                isError = isInvalid,
                                singleLine = true,
                                label = { Text(text = stringResource(R.string.picker_trim_end)) },
                                placeholder = { Text(text = TrimValidator.endPlaceholder(durationSeconds)) },
                                shape = RoundedCornerShape(12.dp),
                                modifier = Modifier.weight(1f),
                            )
                        }
                        val summaryText = when {
                            trimDisabledBySubtitles -> stringResource(R.string.picker_trim_disabled_subtitles)
                            trimSummary is TrimSummary.Invalid -> trimSummary.message
                            trimSummary is TrimSummary.Valid -> {
                                val parts = buildList {
                                    val kept = trimSummary.keptSeconds
                                    if (kept != null) {
                                        add(
                                            stringResource(
                                                R.string.picker_trim_keeps,
                                                Formatters.formatDuration(kept.toDouble()),
                                            ),
                                        )
                                    } else {
                                        add(stringResource(R.string.picker_trim_keeps_range))
                                    }
                                    val est = trimSummary.estimatedBytes
                                    if (est != null && est > 0L) {
                                        add(
                                            stringResource(
                                                R.string.picker_trim_about_size,
                                                Formatters.formatBytes(est),
                                            ),
                                        )
                                    }
                                }
                                parts.joinToString(" · ")
                            }
                            else -> stringResource(R.string.picker_trim_hint)
                        }
                        Text(
                            text = summaryText,
                            style = MaterialTheme.typography.labelSmall,
                            color = if (isInvalid) palette.danger else palette.inkFaint,
                        )
                    }
                }

                if (multipleItems) {
                    PackagingSelector(
                        packaging = packaging,
                        onPackagingChange = onPackagingChange,
                    )
                }
            }
        }
    }
}
