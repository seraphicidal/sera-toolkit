package dev.sera.node.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.CheckCircle
import androidx.compose.material.icons.rounded.ContentPaste
import androidx.compose.material.icons.rounded.ErrorOutline
import androidx.compose.material.icons.rounded.Warning
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import dev.sera.node.R
import dev.sera.node.data.ParsedEnvConfig
import dev.sera.node.ui.theme.LocalSeraPalette
import kotlinx.coroutines.delay
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

@Composable
internal fun ConnectionTestBanner(state: ConnectionTestUiState) {
    val palette = LocalSeraPalette.current
    when (state) {
        ConnectionTestUiState.Idle,
        ConnectionTestUiState.Testing,
        -> Unit

        is ConnectionTestUiState.Success -> {
            Surface(
                shape = RoundedCornerShape(10.dp),
                color = palette.successWash,
                border = BorderStroke(1.dp, palette.success.copy(alpha = 0.35f)),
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
                        imageVector = Icons.Rounded.CheckCircle,
                        contentDescription = stringResource(R.string.cd_connection_verified),
                        tint = palette.success,
                        modifier = Modifier.size(18.dp),
                    )
                    Text(
                        text = state.message,
                        style = MaterialTheme.typography.bodyMedium,
                        color = palette.success,
                        modifier = Modifier.weight(1f),
                    )
                }
            }
        }

        is ConnectionTestUiState.Error -> {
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
                        contentDescription = stringResource(R.string.cd_connection_failed),
                        tint = palette.danger,
                        modifier = Modifier.size(18.dp),
                    )
                    Text(
                        text = state.message,
                        style = MaterialTheme.typography.bodyMedium,
                        color = palette.danger,
                        modifier = Modifier.weight(1f),
                    )
                }
            }
        }
    }
}

@Composable
internal fun InlineWarningCallout(message: String) {
    val palette = LocalSeraPalette.current
    Surface(
        shape = RoundedCornerShape(10.dp),
        color = palette.warningWash,
        border = BorderStroke(1.dp, palette.warning.copy(alpha = 0.35f)),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(10.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Icon(
                imageVector = Icons.Rounded.Warning,
                contentDescription = stringResource(R.string.cd_warning),
                tint = palette.warning,
                modifier = Modifier.size(18.dp),
            )
            Text(
                text = message,
                style = MaterialTheme.typography.bodyMedium,
                color = palette.warning,
                modifier = Modifier.weight(1f),
            )
        }
    }
}

@Composable
internal fun SettingsSectionCard(
    title: String,
    content: @Composable () -> Unit,
) {
    val palette = LocalSeraPalette.current
    Card(
        shape = RoundedCornerShape(16.dp),
        colors = CardDefaults.cardColors(containerColor = palette.surface),
        border = BorderStroke(1.dp, palette.line),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Text(
                text = title,
                style = MaterialTheme.typography.titleMedium,
                color = palette.ink,
            )
            content()
        }
    }
}

@Composable
internal fun ToggleRow(
    title: String,
    subtitle: String,
    checked: Boolean,
    onCheckedChange: (Boolean) -> Unit,
) {
    val palette = LocalSeraPalette.current
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 56.dp)
            .clip(RoundedCornerShape(10.dp))
            .toggleable(
                value = checked,
                role = Role.Switch,
                onValueChange = onCheckedChange,
            )
            .padding(horizontal = 4.dp, vertical = 6.dp),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(
            modifier = Modifier
                .weight(1f)
                .padding(end = 12.dp),
        ) {
            Text(
                text = title,
                style = MaterialTheme.typography.bodyLarge,
                color = palette.ink,
            )
            Text(
                text = subtitle,
                style = MaterialTheme.typography.bodyMedium,
                color = palette.inkMuted,
            )
        }
        Switch(
            checked = checked,
            onCheckedChange = null,
        )
    }
}

@Composable
internal fun EnvImportDialog(
    onDismiss: () -> Unit,
    onReadClipboard: () -> String?,
    onParseEnvAsync: suspend (String) -> ParsedEnvConfig,
    onApply: (ParsedEnvConfig) -> Unit,
) {
    val palette = LocalSeraPalette.current
    var rawText by rememberSaveable { mutableStateOf("") }
    var preview by remember { mutableStateOf(ParsedEnvConfig()) }
    var parsedForText by remember { mutableStateOf("") }
    var clipboardEmptyNotice by remember { mutableStateOf(false) }

    LaunchedEffect(rawText) {
        if (rawText.isBlank()) {
            preview = ParsedEnvConfig()
            parsedForText = ""
            return@LaunchedEffect
        }
        delay(120L)
        preview = onParseEnvAsync(rawText)
        parsedForText = rawText
    }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.env_dialog_title)) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text(
                    text = stringResource(R.string.env_dialog_description),
                    style = MaterialTheme.typography.bodyMedium,
                    color = palette.inkMuted,
                )
                FilledTonalButton(
                    onClick = {
                        val pasted = onReadClipboard()
                        if (!pasted.isNullOrBlank()) {
                            rawText = pasted
                            clipboardEmptyNotice = false
                        } else {
                            clipboardEmptyNotice = true
                        }
                    },
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 48.dp),
                ) {
                    Icon(Icons.Rounded.ContentPaste, contentDescription = null, modifier = Modifier.size(18.dp))
                    Spacer(modifier = Modifier.width(8.dp))
                    Text(stringResource(R.string.env_dialog_paste_clipboard))
                }
                if (clipboardEmptyNotice) {
                    Text(
                        text = stringResource(R.string.env_dialog_clipboard_empty),
                        style = MaterialTheme.typography.labelMedium,
                        color = palette.warning,
                    )
                }
                OutlinedTextField(
                    value = rawText,
                    onValueChange = {
                        rawText = it
                        clipboardEmptyNotice = false
                    },
                    minLines = 5,
                    maxLines = 9,
                    placeholder = {
                        Text(stringResource(R.string.env_dialog_placeholder))
                    },
                    keyboardOptions = KeyboardOptions(autoCorrectEnabled = false),
                    modifier = Modifier.fillMaxWidth(),
                )
                if (preview.importedFields.isNotEmpty()) {
                    Text(
                        text = stringResource(R.string.env_dialog_detected, preview.importedFields.joinToString(", ")),
                        style = MaterialTheme.typography.labelMedium,
                        color = palette.success,
                    )
                }
            }
        },
        confirmButton = {
            Button(
                onClick = { onApply(preview) },
                enabled = preview.importedFields.isNotEmpty() && parsedForText == rawText,
                modifier = Modifier.heightIn(min = 48.dp),
            ) {
                Text(stringResource(R.string.action_import))
            }
        },
        dismissButton = {
            TextButton(
                onClick = onDismiss,
                modifier = Modifier.heightIn(min = 48.dp),
            ) {
                Text(stringResource(R.string.action_cancel))
            }
        },
    )
}

internal fun isValidHttpUrl(raw: String): Boolean {
    val trimmed = raw.trim()
    if (trimmed.isEmpty()) return false
    val candidate = if (
        trimmed.startsWith("http://", ignoreCase = true) ||
        trimmed.startsWith("https://", ignoreCase = true)
    ) {
        trimmed
    } else {
        "http://$trimmed"
    }
    return candidate.toHttpUrlOrNull() != null
}
