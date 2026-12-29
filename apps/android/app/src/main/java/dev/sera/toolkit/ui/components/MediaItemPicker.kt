package dev.sera.toolkit.ui.components

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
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
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import coil.compose.AsyncImage
import dev.sera.toolkit.R
import dev.sera.toolkit.data.SeraApiClient
import dev.sera.toolkit.domain.Formatters
import dev.sera.toolkit.domain.SelectionLogic
import dev.sera.toolkit.model.MediaInfo
import dev.sera.toolkit.model.MediaItem
import dev.sera.toolkit.model.MediaKind
import dev.sera.toolkit.ui.theme.LocalSeraPalette

@Composable
fun CollectionItemPicker(
    info: MediaInfo,
    serverUrl: String,
    selectedIds: Set<String>,
    maxItems: Int,
    onToggleItem: (String) -> Unit,
    onSelectItems: (Set<String>) -> Unit,
    modifier: Modifier = Modifier,
) {
    if (info.items.size <= 1) return
    val palette = LocalSeraPalette.current
    var filterQuery by rememberSaveable(info.id) { mutableStateOf("") }
    val showFilter = info.items.size > 6
    val visibleItems = remember(info.items, filterQuery, showFilter) {
        if (showFilter) SelectionLogic.filterMediaItems(info.items, filterQuery) else info.items
    }
    val isFiltered = showFilter && visibleItems.size != info.items.size
    val atCap = selectedIds.size >= maxItems
    val cappedPlaylist = info.items.size > maxItems
    val cappedVisible = visibleItems.size > maxItems

    Column(
        modifier = modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            val foundText = Formatters.pluralize(info.items.size, "item")
            val headerLabel = if (isFiltered) {
                stringResource(
                    R.string.picker_items_matches,
                    foundText,
                    Formatters.pluralize(visibleItems.size, "match", "matches"),
                )
            } else {
                stringResource(R.string.picker_items_found, foundText)
            }
            Text(
                text = headerLabel.uppercase(),
                style = MaterialTheme.typography.labelMedium,
                color = palette.inkFaint,
            )
            Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                TextButton(
                    onClick = {
                        val base = if (isFiltered) selectedIds else emptySet()
                        val next = SelectionLogic.selectItemsUpToMax(visibleItems, maxItems, base)
                        onSelectItems(next)
                    },
                ) {
                    Text(
                        text = when {
                            cappedVisible -> stringResource(R.string.action_select_first, maxItems)
                            isFiltered -> stringResource(R.string.action_select_matches)
                            else -> stringResource(R.string.action_select_all)
                        },
                    )
                }
                TextButton(
                    enabled = selectedIds.isNotEmpty(),
                    onClick = { onSelectItems(emptySet()) },
                ) {
                    Text(text = stringResource(R.string.action_clear))
                }
            }
        }

        if (showFilter) {
            OutlinedTextField(
                value = filterQuery,
                onValueChange = { filterQuery = it },
                singleLine = true,
                placeholder = { Text(text = stringResource(R.string.picker_filter_placeholder)) },
                trailingIcon = if (filterQuery.isNotEmpty()) {
                    {
                        IconButton(onClick = { filterQuery = "" }) {
                            Icon(Icons.Rounded.Close, contentDescription = stringResource(R.string.action_clear))
                        }
                    }
                } else {
                    null
                },
                shape = RoundedCornerShape(12.dp),
                modifier = Modifier.fillMaxWidth(),
            )
        }

        if (visibleItems.isEmpty()) {
            Surface(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(12.dp),
                color = palette.sunken,
                border = BorderStroke(1.dp, palette.line),
            ) {
                Text(
                    text = stringResource(R.string.picker_no_matches, filterQuery),
                    style = MaterialTheme.typography.bodyMedium,
                    color = palette.inkMuted,
                    modifier = Modifier.padding(14.dp),
                )
            }
        } else {
            val gridHeight = if (visibleItems.size <= 2) 150.dp else if (visibleItems.size <= 4) 260.dp else 280.dp
            LazyVerticalGrid(
                columns = GridCells.Fixed(2),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = gridHeight),
            ) {
                items(visibleItems, key = { it.id }) { item ->
                    val isSelected = item.id in selectedIds
                    val isDisabled = !isSelected && atCap
                    MediaItemTile(
                        item = item,
                        serverUrl = serverUrl,
                        selected = isSelected,
                        disabled = isDisabled,
                        onClick = { onToggleItem(item.id) },
                    )
                }
            }
        }

        val countLabel = if (selectedIds.isEmpty()) {
            stringResource(R.string.picker_select_at_least_one)
        } else if (cappedPlaylist) {
            stringResource(
                R.string.picker_selected_count_capped,
                Formatters.pluralize(selectedIds.size, "item"),
                maxItems,
            )
        } else {
            stringResource(
                R.string.picker_selected_count,
                Formatters.pluralize(selectedIds.size, "item"),
            )
        }
        Text(
            text = countLabel,
            style = MaterialTheme.typography.bodyMedium,
            color = if (selectedIds.isEmpty()) palette.danger else palette.inkMuted,
        )
        if (atCap && cappedPlaylist) {
            Text(
                text = stringResource(R.string.picker_cap_notice, maxItems),
                style = MaterialTheme.typography.labelSmall,
                color = palette.inkFaint,
            )
        }
    }
}

@Composable
private fun MediaItemTile(
    item: MediaItem,
    serverUrl: String,
    selected: Boolean,
    disabled: Boolean,
    onClick: () -> Unit,
) {
    val palette = LocalSeraPalette.current
    val thumbUrl = remember(serverUrl, item.thumbnail) {
        SeraApiClient.resolveApiPath(serverUrl, item.thumbnail)
    }
    val displayTitle = item.title?.takeIf { it.isNotBlank() }
        ?: Formatters.kindLabel(if (item.kind == MediaKind.UNKNOWN) MediaKind.VIDEO else item.kind)
    val duration = remember(item.duration) { Formatters.formatDuration(item.duration) }

    Surface(
        modifier = Modifier
            .fillMaxWidth()
            .alpha(if (disabled) 0.45f else 1f)
            .clip(RoundedCornerShape(12.dp))
            .clickable(enabled = !disabled, onClick = onClick),
        shape = RoundedCornerShape(12.dp),
        color = if (selected) palette.accentWash else palette.surface,
        border = BorderStroke(
            width = if (selected) 1.5.dp else 1.dp,
            color = if (selected) palette.accent else palette.line,
        ),
    ) {
        Column {
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .aspectRatio(4f / 3f)
                    .background(palette.sunken),
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    imageVector = kindIcon(item.kind),
                    contentDescription = null,
                    tint = palette.inkFaint,
                    modifier = Modifier.size(24.dp),
                )
                if (thumbUrl != null) {
                    AsyncImage(
                        model = thumbUrl,
                        contentDescription = null,
                        contentScale = ContentScale.Crop,
                        modifier = Modifier.fillMaxSize(),
                    )
                }
                Box(
                    modifier = Modifier
                        .align(Alignment.TopEnd)
                        .padding(6.dp)
                        .size(22.dp)
                        .clip(CircleShape)
                        .background(if (selected) palette.accent else palette.surface.copy(alpha = 0.85f))
                        .border(
                            1.dp,
                            if (selected) palette.accent else palette.lineStrong,
                            CircleShape,
                        ),
                    contentAlignment = Alignment.Center,
                ) {
                    if (selected) {
                        Icon(
                            imageVector = Icons.Rounded.Check,
                            contentDescription = null,
                            tint = palette.accentInk,
                            modifier = Modifier.size(14.dp),
                        )
                    }
                }
            }
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 8.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = "${item.index}. $displayTitle",
                    style = MaterialTheme.typography.labelSmall,
                    color = palette.inkMuted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                if (duration.isNotEmpty()) {
                    Spacer(modifier = Modifier.width(4.dp))
                    Text(
                        text = duration,
                        style = MaterialTheme.typography.labelSmall,
                        color = palette.inkFaint,
                    )
                }
            }
        }
    }
}
