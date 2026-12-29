package dev.sera.node.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.ContentPaste
import androidx.compose.material.icons.rounded.Save
import androidx.compose.material3.Button
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import dev.sera.node.R
import dev.sera.node.data.NodeSettings
import dev.sera.node.data.NodeSettingsDraft
import dev.sera.node.data.ParsedEnvConfig
import dev.sera.node.data.ThemePreference
import dev.sera.node.model.NodeRole
import dev.sera.node.ui.theme.LocalSeraPalette
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

private val GITHUB_REPO_PATTERN = Regex("^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$")

@Immutable
internal data class EditableSettingsSnapshot(
    val apiBaseUrl: String,
    val nodeToken: String,
    val nodeId: String,
    val nodeRole: NodeRole,
    val enableYoutube: Boolean,
    val enableInstagram: Boolean,
    val enableAllProviders: Boolean,
    val instagramSessionId: String,
    val youtubePlayerClients: String,
    val youtubePotProviderUrl: String,
    val redditClientId: String,
    val redditClientSecret: String,
    val allowCellular: Boolean,
    val allowWifi: Boolean,
    val onlyWhileCharging: Boolean,
    val autoStartOnBoot: Boolean,
    val autoUpdateApp: Boolean,
    val autoUpdateTools: Boolean,
    val preferredCapacity: Int,
    val githubReleasesRepo: String,
    val themePreference: ThemePreference,
) {
    fun normalized(): EditableSettingsSnapshot = copy(
        apiBaseUrl = NodeSettings.normalizeBaseUrl(apiBaseUrl),
        nodeToken = nodeToken.trim(),
        nodeId = nodeId.trim().ifEmpty { "android-node" }.take(64),
        instagramSessionId = instagramSessionId.trim(),
        youtubePlayerClients = youtubePlayerClients.trim(),
        youtubePotProviderUrl = NodeSettings.normalizePotProviderUrl(youtubePotProviderUrl),
        redditClientId = redditClientId.trim(),
        redditClientSecret = redditClientSecret.trim(),
        preferredCapacity = preferredCapacity.coerceIn(1, 8),
        githubReleasesRepo = githubReleasesRepo.trim().ifEmpty { NodeSettings.DEFAULT_GITHUB_REPO },
    )

    fun toDraft(): NodeSettingsDraft = NodeSettingsDraft(
        apiBaseUrl = apiBaseUrl,
        nodeToken = nodeToken,
        nodeId = nodeId,
        nodeRole = nodeRole,
        enableYoutube = enableYoutube,
        enableInstagram = enableInstagram,
        enableAllProviders = enableAllProviders,
        instagramSessionId = instagramSessionId,
        youtubePlayerClients = youtubePlayerClients,
        youtubePotProviderUrl = youtubePotProviderUrl,
        redditClientId = redditClientId,
        redditClientSecret = redditClientSecret,
        allowCellular = allowCellular,
        allowWifi = allowWifi,
        onlyWhileCharging = onlyWhileCharging,
        autoStartOnBoot = autoStartOnBoot,
        autoUpdateApp = autoUpdateApp,
        autoUpdateTools = autoUpdateTools,
        preferredCapacity = preferredCapacity,
        githubReleasesRepo = githubReleasesRepo,
        themePreference = themePreference,
    )

    companion object {
        fun from(settings: NodeSettings): EditableSettingsSnapshot = EditableSettingsSnapshot(
            apiBaseUrl = settings.apiBaseUrl,
            nodeToken = settings.nodeToken,
            nodeId = settings.nodeId,
            nodeRole = settings.nodeRole,
            enableYoutube = settings.enableYoutube,
            enableInstagram = settings.enableInstagram,
            enableAllProviders = settings.enableAllProviders,
            instagramSessionId = settings.instagramSessionId,
            youtubePlayerClients = settings.youtubePlayerClients,
            youtubePotProviderUrl = settings.youtubePotProviderUrl,
            redditClientId = settings.redditClientId,
            redditClientSecret = settings.redditClientSecret,
            allowCellular = settings.allowCellular,
            allowWifi = settings.allowWifi,
            onlyWhileCharging = settings.onlyWhileCharging,
            autoStartOnBoot = settings.autoStartOnBoot,
            autoUpdateApp = settings.autoUpdateApp,
            autoUpdateTools = settings.autoUpdateTools,
            preferredCapacity = settings.preferredCapacity,
            githubReleasesRepo = settings.githubReleasesRepo,
            themePreference = settings.themePreference,
        )
    }
}

@Composable
fun SettingsScreen(
    settings: NodeSettings,
    connectionTestState: ConnectionTestUiState,
    secretStorageState: SecretStorageRePairState = SecretStorageRePairState(),
    onTestConnection: (apiBaseUrl: String, nodeToken: String, nodeId: String) -> Unit,
    onResetConnectionTest: () -> Unit,
    onThemeChange: (ThemePreference) -> Unit,
    onReadClipboard: () -> String?,
    onParseEnvAsync: suspend (String) -> ParsedEnvConfig,
    onImportEnv: (ParsedEnvConfig) -> Unit,
    onSave: (NodeSettingsDraft) -> Unit,
) {
    val palette = LocalSeraPalette.current
    val persistedSnapshot = remember(
        settings.apiBaseUrl,
        settings.nodeToken,
        settings.nodeId,
        settings.nodeRole,
        settings.enableYoutube,
        settings.enableInstagram,
        settings.enableAllProviders,
        settings.instagramSessionId,
        settings.youtubePlayerClients,
        settings.youtubePotProviderUrl,
        settings.redditClientId,
        settings.redditClientSecret,
        settings.allowCellular,
        settings.allowWifi,
        settings.onlyWhileCharging,
        settings.autoStartOnBoot,
        settings.autoUpdateApp,
        settings.autoUpdateTools,
        settings.preferredCapacity,
        settings.githubReleasesRepo,
        settings.themePreference,
    ) {
        EditableSettingsSnapshot.from(settings)
    }

    var apiBaseUrl by rememberSaveable { mutableStateOf(persistedSnapshot.apiBaseUrl) }
    var nodeToken by rememberSaveable { mutableStateOf(persistedSnapshot.nodeToken) }
    var nodeId by rememberSaveable { mutableStateOf(persistedSnapshot.nodeId) }
    var nodeRoleName by rememberSaveable { mutableStateOf(persistedSnapshot.nodeRole.name) }
    val nodeRole = NodeRole.entries.firstOrNull { it.name == nodeRoleName } ?: NodeRole.BACKUP
    var enableYoutube by rememberSaveable { mutableStateOf(persistedSnapshot.enableYoutube) }
    var enableInstagram by rememberSaveable { mutableStateOf(persistedSnapshot.enableInstagram) }
    var enableAllProviders by rememberSaveable { mutableStateOf(persistedSnapshot.enableAllProviders) }
    var instagramSessionId by rememberSaveable { mutableStateOf(persistedSnapshot.instagramSessionId) }
    var youtubePlayerClients by rememberSaveable { mutableStateOf(persistedSnapshot.youtubePlayerClients) }
    var youtubePotProviderUrl by rememberSaveable { mutableStateOf(persistedSnapshot.youtubePotProviderUrl) }
    var redditClientId by rememberSaveable { mutableStateOf(persistedSnapshot.redditClientId) }
    var redditClientSecret by rememberSaveable { mutableStateOf(persistedSnapshot.redditClientSecret) }
    var allowCellular by rememberSaveable { mutableStateOf(persistedSnapshot.allowCellular) }
    var allowWifi by rememberSaveable { mutableStateOf(persistedSnapshot.allowWifi) }
    var onlyWhileCharging by rememberSaveable { mutableStateOf(persistedSnapshot.onlyWhileCharging) }
    var autoStartOnBoot by rememberSaveable { mutableStateOf(persistedSnapshot.autoStartOnBoot) }
    var autoUpdateApp by rememberSaveable { mutableStateOf(persistedSnapshot.autoUpdateApp) }
    var autoUpdateTools by rememberSaveable { mutableStateOf(persistedSnapshot.autoUpdateTools) }
    var preferredCapacity by rememberSaveable { mutableIntStateOf(persistedSnapshot.preferredCapacity) }
    var githubReleasesRepo by rememberSaveable { mutableStateOf(persistedSnapshot.githubReleasesRepo) }
    var themePreferenceName by rememberSaveable { mutableStateOf(persistedSnapshot.themePreference.name) }
    val themePreference = ThemePreference.entries.firstOrNull { it.name == themePreferenceName }
        ?: ThemePreference.SYSTEM

    var showToken by rememberSaveable { mutableStateOf(false) }
    var showSessionId by rememberSaveable { mutableStateOf(false) }
    var showRedditSecret by rememberSaveable { mutableStateOf(false) }
    var showImportDialog by rememberSaveable { mutableStateOf(false) }

    var hasInitialized by rememberSaveable { mutableStateOf(false) }
    var syncedBaseline by remember { mutableStateOf(persistedSnapshot) }
    var pendingSaveSync by remember { mutableStateOf(false) }

    val currentDraft = EditableSettingsSnapshot(
        apiBaseUrl = apiBaseUrl,
        nodeToken = nodeToken,
        nodeId = nodeId,
        nodeRole = nodeRole,
        enableYoutube = enableYoutube,
        enableInstagram = enableInstagram,
        enableAllProviders = enableAllProviders,
        instagramSessionId = instagramSessionId,
        youtubePlayerClients = youtubePlayerClients,
        youtubePotProviderUrl = youtubePotProviderUrl,
        redditClientId = redditClientId,
        redditClientSecret = redditClientSecret,
        allowCellular = allowCellular,
        allowWifi = allowWifi,
        onlyWhileCharging = onlyWhileCharging,
        autoStartOnBoot = autoStartOnBoot,
        autoUpdateApp = autoUpdateApp,
        autoUpdateTools = autoUpdateTools,
        preferredCapacity = preferredCapacity,
        githubReleasesRepo = githubReleasesRepo,
        themePreference = themePreference,
    )

    fun applySnapshotToForm(target: EditableSettingsSnapshot) {
        apiBaseUrl = target.apiBaseUrl
        nodeToken = target.nodeToken
        nodeId = target.nodeId
        nodeRoleName = target.nodeRole.name
        enableYoutube = target.enableYoutube
        enableInstagram = target.enableInstagram
        enableAllProviders = target.enableAllProviders
        instagramSessionId = target.instagramSessionId
        youtubePlayerClients = target.youtubePlayerClients
        youtubePotProviderUrl = target.youtubePotProviderUrl
        redditClientId = target.redditClientId
        redditClientSecret = target.redditClientSecret
        allowCellular = target.allowCellular
        allowWifi = target.allowWifi
        onlyWhileCharging = target.onlyWhileCharging
        autoStartOnBoot = target.autoStartOnBoot
        autoUpdateApp = target.autoUpdateApp
        autoUpdateTools = target.autoUpdateTools
        preferredCapacity = target.preferredCapacity
        githubReleasesRepo = target.githubReleasesRepo
        themePreferenceName = target.themePreference.name
    }

    LaunchedEffect(persistedSnapshot) {
        val wasClean = currentDraft == syncedBaseline
        if (!hasInitialized || wasClean || pendingSaveSync) {
            applySnapshotToForm(persistedSnapshot)
            hasInitialized = true
            pendingSaveSync = false
        }
        syncedBaseline = persistedSnapshot
    }

    val isDirty = currentDraft != persistedSnapshot

    val urlSpacesError = stringResource(R.string.settings_err_url_spaces)
    val urlInvalidError = stringResource(R.string.settings_err_url_invalid)
    val tokenSpacesError = stringResource(R.string.settings_err_token_spaces)
    val tokenAsciiError = stringResource(R.string.settings_err_token_ascii)
    val nodeIdLengthError = stringResource(R.string.settings_err_node_id_length)
    val potSpacesError = stringResource(R.string.settings_err_pot_spaces)
    val potSemicolonError = stringResource(R.string.settings_err_pot_semicolon)
    val potLengthError = stringResource(R.string.settings_err_pot_length)
    val githubRepoFormatError = stringResource(R.string.settings_err_github_repo)

    val apiBaseUrlError = remember(apiBaseUrl, urlSpacesError, urlInvalidError) {
        val trimmed = apiBaseUrl.trim()
        when {
            trimmed.isEmpty() -> null
            trimmed.any { it.isWhitespace() || it.isISOControl() } -> urlSpacesError
            NodeSettings.normalizeBaseUrl(trimmed).toHttpUrlOrNull() == null -> urlInvalidError
            else -> null
        }
    }
    val nodeTokenError = remember(nodeToken, tokenSpacesError, tokenAsciiError) {
        val trimmed = nodeToken.trim()
        when {
            trimmed.any { it.isWhitespace() || it.isISOControl() } -> tokenSpacesError
            trimmed.any { it.code !in 0x21..0x7E } -> tokenAsciiError
            else -> null
        }
    }
    val nodeIdError = remember(nodeId, nodeIdLengthError) {
        if (nodeId.trim().length > 64) nodeIdLengthError else null
    }
    val potProviderUrlError = remember(
        youtubePotProviderUrl,
        potSpacesError,
        potSemicolonError,
        potLengthError,
        urlInvalidError,
    ) {
        val trimmed = youtubePotProviderUrl.trim()
        val normalized = NodeSettings.normalizePotProviderUrl(trimmed)
        when {
            trimmed.isEmpty() -> null
            trimmed.any { it.isWhitespace() || it.isISOControl() } -> potSpacesError
            trimmed.contains(';') -> potSemicolonError
            normalized.length > 160 -> potLengthError
            !isValidHttpUrl(trimmed) -> urlInvalidError
            else -> null
        }
    }
    val githubRepoError = remember(githubReleasesRepo, githubRepoFormatError) {
        val trimmed = githubReleasesRepo.trim()
        if (trimmed.isNotEmpty() && !GITHUB_REPO_PATTERN.matches(trimmed)) {
            githubRepoFormatError
        } else {
            null
        }
    }
    val noProvidersEnabled = !enableYoutube && !enableInstagram && !enableAllProviders
    val noNetworkEnabled = !allowWifi && !allowCellular
    val hasBlockingErrors = apiBaseUrlError != null ||
        nodeTokenError != null ||
        nodeIdError != null ||
        potProviderUrlError != null ||
        githubRepoError != null

    if (showImportDialog) {
        EnvImportDialog(
            onDismiss = { showImportDialog = false },
            onReadClipboard = onReadClipboard,
            onParseEnvAsync = onParseEnvAsync,
            onApply = { parsed ->
                onImportEnv(parsed)
                parsed.apiBaseUrl?.let { apiBaseUrl = it }
                parsed.nodeToken?.let { nodeToken = it }
                parsed.nodeId?.let { nodeId = it }
                parsed.nodeRole?.let { nodeRoleName = it.name }
                parsed.enableYoutube?.let { enableYoutube = it }
                parsed.enableInstagram?.let { enableInstagram = it }
                parsed.enableAllProviders?.let { enableAllProviders = it }
                parsed.instagramSessionId?.let { instagramSessionId = it }
                parsed.youtubePlayerClients?.let { youtubePlayerClients = it }
                parsed.youtubePotProviderUrl?.let { youtubePotProviderUrl = it }
                parsed.redditClientId?.let { redditClientId = it }
                parsed.redditClientSecret?.let { redditClientSecret = it }
                parsed.preferredCapacity?.let { preferredCapacity = it }
                parsed.allowCellular?.let { allowCellular = it }
                parsed.allowWifi?.let { allowWifi = it }
                parsed.onlyWhileCharging?.let { onlyWhileCharging = it }
                parsed.githubReleasesRepo?.let { githubReleasesRepo = it }
                pendingSaveSync = parsed.importedFields.isNotEmpty()
                onResetConnectionTest()
                showImportDialog = false
            },
        )
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .imePadding(),
    ) {
        Column(
            modifier = Modifier
                .weight(1f)
                .verticalScroll(rememberScrollState())
                .padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            val degradedSecretStorage = secretStorageState.storageState as? SecretStorageState.Degraded
            if (degradedSecretStorage != null) {
                InlineWarningCallout(degradedSecretStorage.message)
            }

            OutlinedButton(
                onClick = { showImportDialog = true },
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 48.dp),
            ) {
                Icon(Icons.Rounded.ContentPaste, contentDescription = null, modifier = Modifier.size(18.dp))
                Spacer(modifier = Modifier.width(8.dp))
                Text(stringResource(R.string.settings_paste_env_button))
            }

            ServerCredentialsSection(
                apiBaseUrl = apiBaseUrl,
                apiBaseUrlError = apiBaseUrlError,
                onApiBaseUrlChange = {
                    apiBaseUrl = it
                    onResetConnectionTest()
                },
                nodeToken = nodeToken,
                nodeTokenError = nodeTokenError,
                showToken = showToken,
                onToggleShowToken = { showToken = !showToken },
                onNodeTokenChange = {
                    nodeToken = it
                    onResetConnectionTest()
                },
                nodeId = nodeId,
                nodeIdError = nodeIdError,
                onNodeIdChange = {
                    nodeId = it
                    onResetConnectionTest()
                },
                connectionTestState = connectionTestState,
                onTestConnection = { onTestConnection(apiBaseUrl, nodeToken, nodeId) },
                nodeRole = nodeRole,
                onNodeRoleChange = { nodeRoleName = it.name },
                preferredCapacity = preferredCapacity,
                onPreferredCapacityChange = { preferredCapacity = it },
            )

            ProvidersSection(
                enableYoutube = enableYoutube,
                onEnableYoutubeChange = { enableYoutube = it },
                enableInstagram = enableInstagram,
                onEnableInstagramChange = { enableInstagram = it },
                enableAllProviders = enableAllProviders,
                onEnableAllProvidersChange = { enableAllProviders = it },
                noProvidersEnabled = noProvidersEnabled,
                instagramSessionId = instagramSessionId,
                showSessionId = showSessionId,
                onToggleShowSessionId = { showSessionId = !showSessionId },
                onInstagramSessionIdChange = { instagramSessionId = it },
                youtubePlayerClients = youtubePlayerClients,
                onYoutubePlayerClientsChange = { youtubePlayerClients = it },
                youtubePotProviderUrl = youtubePotProviderUrl,
                potProviderUrlError = potProviderUrlError,
                onYoutubePotProviderUrlChange = { youtubePotProviderUrl = it },
                redditClientId = redditClientId,
                onRedditClientIdChange = { redditClientId = it },
                redditClientSecret = redditClientSecret,
                showRedditSecret = showRedditSecret,
                onToggleShowRedditSecret = { showRedditSecret = !showRedditSecret },
                onRedditClientSecretChange = { redditClientSecret = it },
            )

            NetworkPowerSection(
                allowCellular = allowCellular,
                onAllowCellularChange = { allowCellular = it },
                allowWifi = allowWifi,
                onAllowWifiChange = { allowWifi = it },
                noNetworkEnabled = noNetworkEnabled,
                onlyWhileCharging = onlyWhileCharging,
                onOnlyWhileChargingChange = { onlyWhileCharging = it },
                autoStartOnBoot = autoStartOnBoot,
                onAutoStartOnBootChange = { autoStartOnBoot = it },
            )

            UpdatesAppearanceSection(
                autoUpdateTools = autoUpdateTools,
                onAutoUpdateToolsChange = { autoUpdateTools = it },
                autoUpdateApp = autoUpdateApp,
                onAutoUpdateAppChange = { autoUpdateApp = it },
                githubReleasesRepo = githubReleasesRepo,
                githubRepoError = githubRepoError,
                onGithubReleasesRepoChange = { githubReleasesRepo = it },
                themePreference = themePreference,
                onThemeSelect = { pref ->
                    themePreferenceName = pref.name
                    syncedBaseline = syncedBaseline.copy(themePreference = pref)
                    onThemeChange(pref)
                },
            )

            Spacer(modifier = Modifier.height(8.dp))
        }

        HorizontalDivider(color = palette.line)
        Surface(
            color = palette.surface,
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 10.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                if (isDirty) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            text = stringResource(
                                if (hasBlockingErrors) R.string.settings_fix_errors else R.string.settings_unsaved_changes,
                            ),
                            style = MaterialTheme.typography.labelMedium,
                            color = if (hasBlockingErrors) palette.danger else palette.warning,
                            fontWeight = FontWeight.SemiBold,
                        )
                        TextButton(
                            onClick = {
                                applySnapshotToForm(persistedSnapshot)
                                syncedBaseline = persistedSnapshot
                                onResetConnectionTest()
                            },
                        ) {
                            Text(stringResource(R.string.action_discard))
                        }
                    }
                }
                Button(
                    onClick = {
                        val normalizedDraft = currentDraft.normalized()
                        applySnapshotToForm(normalizedDraft)
                        syncedBaseline = normalizedDraft
                        pendingSaveSync = normalizedDraft != persistedSnapshot
                        onSave(normalizedDraft.toDraft())
                    },
                    enabled = !hasBlockingErrors,
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 48.dp),
                ) {
                    Icon(Icons.Rounded.Save, contentDescription = null, modifier = Modifier.size(18.dp))
                    Spacer(modifier = Modifier.width(8.dp))
                    Text(stringResource(if (isDirty) R.string.action_save_changes else R.string.action_save_settings))
                }
            }
        }
    }
}
