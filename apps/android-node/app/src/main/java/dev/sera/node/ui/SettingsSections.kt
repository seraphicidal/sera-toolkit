package dev.sera.node.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.NetworkCheck
import androidx.compose.material.icons.rounded.Visibility
import androidx.compose.material.icons.rounded.VisibilityOff
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import dev.sera.node.R
import dev.sera.node.data.ThemePreference
import dev.sera.node.model.NodeRole
import dev.sera.node.ui.theme.LocalSeraPalette

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun ServerCredentialsSection(
    apiBaseUrl: String,
    apiBaseUrlError: String?,
    onApiBaseUrlChange: (String) -> Unit,
    nodeToken: String,
    nodeTokenError: String?,
    showToken: Boolean,
    onToggleShowToken: () -> Unit,
    onNodeTokenChange: (String) -> Unit,
    nodeId: String,
    nodeIdError: String?,
    onNodeIdChange: (String) -> Unit,
    connectionTestState: ConnectionTestUiState,
    onTestConnection: () -> Unit,
    nodeRole: NodeRole,
    onNodeRoleChange: (NodeRole) -> Unit,
    preferredCapacity: Int,
    onPreferredCapacityChange: (Int) -> Unit,
) {
    val palette = LocalSeraPalette.current
    SettingsSectionCard(title = stringResource(R.string.settings_section_server)) {
        OutlinedTextField(
            value = apiBaseUrl,
            onValueChange = onApiBaseUrlChange,
            label = { Text(stringResource(R.string.settings_label_server_url)) },
            placeholder = { Text(stringResource(R.string.settings_placeholder_server_url)) },
            singleLine = true,
            isError = apiBaseUrlError != null,
            supportingText = apiBaseUrlError?.let { err -> { Text(err) } },
            keyboardOptions = KeyboardOptions(
                keyboardType = KeyboardType.Uri,
                autoCorrectEnabled = false,
                imeAction = ImeAction.Next,
            ),
            modifier = Modifier.fillMaxWidth(),
        )

        OutlinedTextField(
            value = nodeToken,
            onValueChange = onNodeTokenChange,
            label = { Text(stringResource(R.string.settings_label_node_token)) },
            singleLine = true,
            isError = nodeTokenError != null,
            supportingText = nodeTokenError?.let { err -> { Text(err) } },
            visualTransformation = if (showToken) VisualTransformation.None else PasswordVisualTransformation(),
            keyboardOptions = KeyboardOptions(
                keyboardType = KeyboardType.Password,
                autoCorrectEnabled = false,
                imeAction = ImeAction.Next,
            ),
            trailingIcon = {
                IconButton(onClick = onToggleShowToken) {
                    Icon(
                        imageVector = if (showToken) Icons.Rounded.VisibilityOff else Icons.Rounded.Visibility,
                        contentDescription = stringResource(
                            if (showToken) R.string.cd_hide_node_token else R.string.cd_show_node_token,
                        ),
                    )
                }
            },
            modifier = Modifier.fillMaxWidth(),
        )

        OutlinedTextField(
            value = nodeId,
            onValueChange = onNodeIdChange,
            label = { Text(stringResource(R.string.settings_label_node_id)) },
            placeholder = { Text(stringResource(R.string.settings_placeholder_node_id)) },
            singleLine = true,
            isError = nodeIdError != null,
            supportingText = nodeIdError?.let { err -> { Text(err) } },
            keyboardOptions = KeyboardOptions(
                autoCorrectEnabled = false,
                imeAction = ImeAction.Next,
            ),
            modifier = Modifier.fillMaxWidth(),
        )

        FilledTonalButton(
            onClick = onTestConnection,
            enabled = apiBaseUrl.isNotBlank() &&
                nodeToken.isNotBlank() &&
                apiBaseUrlError == null &&
                nodeTokenError == null &&
                connectionTestState !is ConnectionTestUiState.Testing,
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 48.dp),
        ) {
            if (connectionTestState is ConnectionTestUiState.Testing) {
                CircularProgressIndicator(
                    modifier = Modifier.size(16.dp),
                    strokeWidth = 2.dp,
                )
                Spacer(modifier = Modifier.width(8.dp))
                Text(stringResource(R.string.settings_testing_connection))
            } else {
                Icon(Icons.Rounded.NetworkCheck, contentDescription = null, modifier = Modifier.size(18.dp))
                Spacer(modifier = Modifier.width(8.dp))
                Text(stringResource(R.string.settings_test_connection))
            }
        }

        ConnectionTestBanner(state = connectionTestState)

        Text(
            text = stringResource(R.string.settings_label_node_role),
            style = MaterialTheme.typography.bodyMedium,
            color = palette.inkMuted,
        )
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            NodeRole.entries.forEach { candidate ->
                val chipLabel = if (candidate == NodeRole.BACKUP) {
                    stringResource(R.string.settings_role_default_format, candidate.label)
                } else {
                    candidate.label
                }
                FilterChip(
                    selected = nodeRole == candidate,
                    onClick = { onNodeRoleChange(candidate) },
                    label = { Text(chipLabel) },
                )
            }
        }
        Text(
            text = stringResource(
                if (nodeRole == NodeRole.BACKUP) R.string.settings_role_backup_desc else R.string.settings_role_primary_desc,
            ),
            style = MaterialTheme.typography.bodyMedium,
            color = palette.inkMuted,
        )

        Text(
            text = stringResource(R.string.settings_label_capacity),
            style = MaterialTheme.typography.bodyMedium,
            color = palette.inkMuted,
        )
        FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            listOf(1, 2, 3, 4, 6, 8).forEach { cap ->
                FilterChip(
                    selected = preferredCapacity == cap,
                    onClick = { onPreferredCapacityChange(cap) },
                    label = { Text(cap.toString()) },
                )
            }
        }
    }
}

@Composable
internal fun ProvidersSection(
    enableYoutube: Boolean,
    onEnableYoutubeChange: (Boolean) -> Unit,
    enableInstagram: Boolean,
    onEnableInstagramChange: (Boolean) -> Unit,
    enableAllProviders: Boolean,
    onEnableAllProvidersChange: (Boolean) -> Unit,
    noProvidersEnabled: Boolean,
    instagramSessionId: String,
    showSessionId: Boolean,
    onToggleShowSessionId: () -> Unit,
    onInstagramSessionIdChange: (String) -> Unit,
    youtubePlayerClients: String,
    onYoutubePlayerClientsChange: (String) -> Unit,
    youtubePotProviderUrl: String,
    potProviderUrlError: String?,
    onYoutubePotProviderUrlChange: (String) -> Unit,
    redditClientId: String,
    onRedditClientIdChange: (String) -> Unit,
    redditClientSecret: String,
    showRedditSecret: Boolean,
    onToggleShowRedditSecret: () -> Unit,
    onRedditClientSecretChange: (String) -> Unit,
) {
    SettingsSectionCard(title = stringResource(R.string.settings_section_providers)) {
        ToggleRow(
            title = stringResource(R.string.settings_toggle_youtube_title),
            subtitle = stringResource(R.string.settings_toggle_youtube_subtitle),
            checked = enableYoutube,
            onCheckedChange = onEnableYoutubeChange,
        )
        ToggleRow(
            title = stringResource(R.string.settings_toggle_instagram_title),
            subtitle = stringResource(R.string.settings_toggle_instagram_subtitle),
            checked = enableInstagram,
            onCheckedChange = onEnableInstagramChange,
        )
        ToggleRow(
            title = stringResource(R.string.settings_toggle_all_sites_title),
            subtitle = stringResource(R.string.settings_toggle_all_sites_subtitle),
            checked = enableAllProviders,
            onCheckedChange = onEnableAllProvidersChange,
        )
        if (noProvidersEnabled) {
            InlineWarningCallout(stringResource(R.string.settings_warn_no_providers))
        }
        OutlinedTextField(
            value = instagramSessionId,
            onValueChange = onInstagramSessionIdChange,
            label = { Text(stringResource(R.string.settings_label_instagram_session)) },
            placeholder = { Text(stringResource(R.string.settings_placeholder_instagram_session)) },
            singleLine = true,
            visualTransformation = if (showSessionId) VisualTransformation.None else PasswordVisualTransformation(),
            keyboardOptions = KeyboardOptions(
                keyboardType = KeyboardType.Password,
                autoCorrectEnabled = false,
                imeAction = ImeAction.Next,
            ),
            trailingIcon = {
                IconButton(onClick = onToggleShowSessionId) {
                    Icon(
                        imageVector = if (showSessionId) Icons.Rounded.VisibilityOff else Icons.Rounded.Visibility,
                        contentDescription = stringResource(
                            if (showSessionId) R.string.cd_hide_instagram_session else R.string.cd_show_instagram_session,
                        ),
                    )
                }
            },
            modifier = Modifier.fillMaxWidth(),
        )
        OutlinedTextField(
            value = youtubePlayerClients,
            onValueChange = onYoutubePlayerClientsChange,
            label = { Text(stringResource(R.string.settings_label_youtube_clients)) },
            placeholder = { Text(stringResource(R.string.settings_placeholder_youtube_clients)) },
            singleLine = true,
            keyboardOptions = KeyboardOptions(
                autoCorrectEnabled = false,
                imeAction = ImeAction.Next,
            ),
            modifier = Modifier.fillMaxWidth(),
        )
        OutlinedTextField(
            value = youtubePotProviderUrl,
            onValueChange = onYoutubePotProviderUrlChange,
            label = { Text(stringResource(R.string.settings_label_pot_url)) },
            placeholder = { Text(stringResource(R.string.settings_placeholder_pot_url)) },
            singleLine = true,
            isError = potProviderUrlError != null,
            supportingText = potProviderUrlError?.let { err -> { Text(err) } },
            keyboardOptions = KeyboardOptions(
                keyboardType = KeyboardType.Uri,
                autoCorrectEnabled = false,
                imeAction = ImeAction.Next,
            ),
            modifier = Modifier.fillMaxWidth(),
        )
        OutlinedTextField(
            value = redditClientId,
            onValueChange = onRedditClientIdChange,
            label = { Text(stringResource(R.string.settings_label_reddit_id)) },
            placeholder = { Text(stringResource(R.string.settings_placeholder_reddit_id)) },
            singleLine = true,
            keyboardOptions = KeyboardOptions(
                autoCorrectEnabled = false,
                imeAction = ImeAction.Next,
            ),
            modifier = Modifier.fillMaxWidth(),
        )
        OutlinedTextField(
            value = redditClientSecret,
            onValueChange = onRedditClientSecretChange,
            label = { Text(stringResource(R.string.settings_label_reddit_secret)) },
            placeholder = { Text(stringResource(R.string.settings_placeholder_reddit_secret)) },
            singleLine = true,
            visualTransformation = if (showRedditSecret) VisualTransformation.None else PasswordVisualTransformation(),
            keyboardOptions = KeyboardOptions(
                keyboardType = KeyboardType.Password,
                autoCorrectEnabled = false,
                imeAction = ImeAction.Next,
            ),
            trailingIcon = {
                IconButton(onClick = onToggleShowRedditSecret) {
                    Icon(
                        imageVector = if (showRedditSecret) Icons.Rounded.VisibilityOff else Icons.Rounded.Visibility,
                        contentDescription = stringResource(
                            if (showRedditSecret) R.string.cd_hide_reddit_secret else R.string.cd_show_reddit_secret,
                        ),
                    )
                }
            },
            modifier = Modifier.fillMaxWidth(),
        )
    }
}

@Composable
internal fun NetworkPowerSection(
    allowCellular: Boolean,
    onAllowCellularChange: (Boolean) -> Unit,
    allowWifi: Boolean,
    onAllowWifiChange: (Boolean) -> Unit,
    noNetworkEnabled: Boolean,
    onlyWhileCharging: Boolean,
    onOnlyWhileChargingChange: (Boolean) -> Unit,
    autoStartOnBoot: Boolean,
    onAutoStartOnBootChange: (Boolean) -> Unit,
) {
    SettingsSectionCard(title = stringResource(R.string.settings_section_network)) {
        ToggleRow(
            title = stringResource(R.string.settings_toggle_cellular_title),
            subtitle = stringResource(R.string.settings_toggle_cellular_subtitle),
            checked = allowCellular,
            onCheckedChange = onAllowCellularChange,
        )
        ToggleRow(
            title = stringResource(R.string.settings_toggle_wifi_title),
            subtitle = stringResource(R.string.settings_toggle_wifi_subtitle),
            checked = allowWifi,
            onCheckedChange = onAllowWifiChange,
        )
        if (noNetworkEnabled) {
            InlineWarningCallout(stringResource(R.string.settings_warn_no_network))
        }
        ToggleRow(
            title = stringResource(R.string.settings_toggle_charging_title),
            subtitle = stringResource(R.string.settings_toggle_charging_subtitle),
            checked = onlyWhileCharging,
            onCheckedChange = onOnlyWhileChargingChange,
        )
        ToggleRow(
            title = stringResource(R.string.settings_toggle_boot_title),
            subtitle = stringResource(R.string.settings_toggle_boot_subtitle),
            checked = autoStartOnBoot,
            onCheckedChange = onAutoStartOnBootChange,
        )
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun UpdatesAppearanceSection(
    autoUpdateTools: Boolean,
    onAutoUpdateToolsChange: (Boolean) -> Unit,
    autoUpdateApp: Boolean,
    onAutoUpdateAppChange: (Boolean) -> Unit,
    githubReleasesRepo: String,
    githubRepoError: String?,
    onGithubReleasesRepoChange: (String) -> Unit,
    themePreference: ThemePreference,
    onThemeSelect: (ThemePreference) -> Unit,
) {
    val palette = LocalSeraPalette.current
    SettingsSectionCard(title = stringResource(R.string.settings_section_updates)) {
        ToggleRow(
            title = stringResource(R.string.settings_toggle_auto_tools_title),
            subtitle = stringResource(R.string.settings_toggle_auto_tools_subtitle),
            checked = autoUpdateTools,
            onCheckedChange = onAutoUpdateToolsChange,
        )
        ToggleRow(
            title = stringResource(R.string.settings_toggle_auto_app_title),
            subtitle = stringResource(R.string.settings_toggle_auto_app_subtitle),
            checked = autoUpdateApp,
            onCheckedChange = onAutoUpdateAppChange,
        )
        OutlinedTextField(
            value = githubReleasesRepo,
            onValueChange = onGithubReleasesRepoChange,
            label = { Text(stringResource(R.string.settings_label_github_repo)) },
            placeholder = { Text(stringResource(R.string.settings_placeholder_github_repo)) },
            singleLine = true,
            isError = githubRepoError != null,
            supportingText = githubRepoError?.let { err -> { Text(err) } },
            keyboardOptions = KeyboardOptions(
                autoCorrectEnabled = false,
                imeAction = ImeAction.Done,
            ),
            modifier = Modifier.fillMaxWidth(),
        )
        Text(
            text = stringResource(R.string.settings_label_theme),
            style = MaterialTheme.typography.bodyMedium,
            color = palette.inkMuted,
        )
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            ThemePreference.entries.forEach { pref ->
                FilterChip(
                    selected = themePreference == pref,
                    onClick = { onThemeSelect(pref) },
                    label = { Text(pref.label) },
                )
            }
        }
    }
}
