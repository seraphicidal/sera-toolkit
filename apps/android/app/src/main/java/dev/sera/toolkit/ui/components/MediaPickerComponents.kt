package dev.sera.toolkit.ui.components

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Audiotrack
import androidx.compose.material.icons.rounded.Description
import androidx.compose.material.icons.rounded.Download
import androidx.compose.material.icons.rounded.ErrorOutline
import androidx.compose.material.icons.rounded.GifBox
import androidx.compose.material.icons.rounded.Image
import androidx.compose.material.icons.rounded.Movie
import androidx.compose.material.icons.rounded.WarningAmber
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import coil.compose.AsyncImage
import dev.sera.toolkit.R
import dev.sera.toolkit.data.SeraApiClient
import dev.sera.toolkit.domain.Formatters
import dev.sera.toolkit.domain.ResolvedSelection
import dev.sera.toolkit.domain.TrimSummary
import dev.sera.toolkit.model.JobError
import dev.sera.toolkit.model.MediaInfo
import dev.sera.toolkit.model.MediaKind
import dev.sera.toolkit.model.SubtitleRequest
import dev.sera.toolkit.ui.theme.LocalSeraPalette

fun kindIcon(kind: MediaKind): ImageVector = when (kind) {
    MediaKind.VIDEO -> Icons.Rounded.Movie
    MediaKind.AUDIO -> Icons.Rounded.Audiotrack
    MediaKind.IMAGE -> Icons.Rounded.Image
    MediaKind.GIF -> Icons.Rounded.GifBox
    MediaKind.FILE -> Icons.Rounded.Description
    MediaKind.UNKNOWN -> Icons.Rounded.Movie
}

@Composable
fun NodeOfflineBanner(modifier: Modifier = Modifier) {
    val palette = LocalSeraPalette.current
    Surface(
        modifier = modifier.fillMaxWidth(),
        shape = RoundedCornerShape(12.dp),
        color = palette.sunken,
        border = BorderStroke(1.dp, palette.warning.copy(alpha = 0.45f)),
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Icon(
                imageVector = Icons.Rounded.WarningAmber,
                contentDescription = null,
                tint = palette.warning,
                modifier = Modifier.size(18.dp),
            )
            Text(
                text = stringResource(R.string.node_offline_banner),
                style = MaterialTheme.typography.bodyMedium,
                color = palette.inkMuted,
            )
        }
    }
}

@Composable
fun ErrorCard(
    error: JobError,
    modifier: Modifier = Modifier,
    onRetry: (() -> Unit)? = null,
    onDismiss: (() -> Unit)? = null,
) {
    val palette = LocalSeraPalette.current
    Surface(
        modifier = modifier.fillMaxWidth(),
        shape = RoundedCornerShape(14.dp),
        color = palette.dangerWash,
        border = BorderStroke(1.dp, palette.danger.copy(alpha = 0.35f)),
    ) {
        Column(
            modifier = Modifier.padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(
                verticalAlignment = Alignment.Top,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Icon(
                    imageVector = Icons.Rounded.ErrorOutline,
                    contentDescription = null,
                    tint = palette.danger,
                    modifier = Modifier.size(20.dp),
                )
                Column(
                    modifier = Modifier.weight(1f),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Text(
                        text = error.message,
                        style = MaterialTheme.typography.bodyMedium,
                        fontWeight = FontWeight.Medium,
                        color = palette.ink,
                    )
                    if (!error.hint.isNullOrBlank()) {
                        Text(
                            text = error.hint,
                            style = MaterialTheme.typography.bodyMedium,
                            color = palette.inkMuted,
                        )
                    }
                }
            }
            if ((error.retryable && onRetry != null) || onDismiss != null) {
                Row(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    if (error.retryable && onRetry != null) {
                        Button(
                            onClick = onRetry,
                            colors = ButtonDefaults.buttonColors(
                                containerColor = palette.accent,
                                contentColor = palette.accentInk,
                            ),
                        ) {
                            Text(text = stringResource(R.string.action_retry))
                        }
                    }
                    if (onDismiss != null) {
                        OutlinedButton(onClick = onDismiss) {
                            Text(text = stringResource(R.string.action_dismiss))
                        }
                    }
                }
            }
        }
    }
}

@Composable
fun MediaPreviewHeader(
    info: MediaInfo,
    serverUrl: String,
    modifier: Modifier = Modifier,
) {
    val palette = LocalSeraPalette.current
    val thumbUrl = remember(serverUrl, info.thumbnail) {
        SeraApiClient.resolveApiPath(serverUrl, info.thumbnail)
    }
    val durationText = remember(info.duration) { Formatters.formatDuration(info.duration) }
    val subtitleParts = remember(info.providerLabel, info.author, durationText) {
        listOfNotNull(
            info.providerLabel.takeIf { it.isNotBlank() },
            info.author?.takeIf { it.isNotBlank() },
            durationText.takeIf { it.isNotBlank() },
        ).joinToString(" · ")
    }

    Row(
        modifier = modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(
            modifier = Modifier
                .size(72.dp)
                .clip(RoundedCornerShape(12.dp))
                .background(palette.sunken)
                .border(1.dp, palette.line, RoundedCornerShape(12.dp)),
            contentAlignment = Alignment.Center,
        ) {
            Icon(
                imageVector = kindIcon(info.items.firstOrNull()?.kind ?: MediaKind.VIDEO),
                contentDescription = null,
                tint = palette.inkFaint,
                modifier = Modifier.size(28.dp),
            )
            if (thumbUrl != null) {
                AsyncImage(
                    model = thumbUrl,
                    contentDescription = null,
                    contentScale = ContentScale.Crop,
                    modifier = Modifier.fillMaxSize(),
                )
            }
        }

        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Text(
                text = info.title.ifBlank { info.url },
                style = MaterialTheme.typography.titleMedium,
                color = palette.ink,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
            if (subtitleParts.isNotEmpty()) {
                Text(
                    text = subtitleParts,
                    style = MaterialTheme.typography.bodyMedium,
                    color = palette.inkMuted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}

@Composable
fun PrimaryDownloadButton(
    selection: ResolvedSelection?,
    trimSummary: TrimSummary,
    subtitlesRequest: SubtitleRequest?,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val palette = LocalSeraPalette.current
    val enabled = (selection?.optionIds?.isNotEmpty() == true) && trimSummary !is TrimSummary.Invalid

    val baseLabel = when {
        subtitlesRequest?.only == true -> stringResource(R.string.action_download_subtitles)
        selection != null && selection.fileCount > 1 ->
            stringResource(R.string.action_download_files, selection.fileCount)
        else -> stringResource(R.string.action_download)
    }

    val sizeSuffix = when {
        subtitlesRequest?.only == true -> ""
        trimSummary is TrimSummary.Valid && trimSummary.estimatedBytes != null && trimSummary.estimatedBytes > 0L ->
            " · ~${Formatters.formatBytes(trimSummary.estimatedBytes)}"
        selection?.totalBytes != null && selection.totalBytes > 0L ->
            " · ${if (selection.anyApproximate) "~" else ""}${Formatters.formatBytes(selection.totalBytes)}"
        else -> ""
    }

    Button(
        onClick = onClick,
        enabled = enabled,
        shape = RoundedCornerShape(12.dp),
        colors = ButtonDefaults.buttonColors(
            containerColor = palette.accent,
            contentColor = palette.accentInk,
            disabledContainerColor = palette.sunken,
            disabledContentColor = palette.inkFaint,
        ),
        modifier = modifier
            .fillMaxWidth()
            .height(48.dp),
    ) {
        Icon(
            imageVector = Icons.Rounded.Download,
            contentDescription = null,
            modifier = Modifier.size(18.dp),
        )
        Spacer(modifier = Modifier.width(8.dp))
        Text(
            text = baseLabel + sizeSuffix,
            style = MaterialTheme.typography.bodyLarge,
            fontWeight = FontWeight.Medium,
        )
    }
}
