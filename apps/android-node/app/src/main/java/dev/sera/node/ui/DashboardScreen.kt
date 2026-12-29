package dev.sera.node.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import dev.sera.node.data.NodeSettings
import dev.sera.node.model.NetworkState
import dev.sera.node.service.NodeRuntimeSnapshot
import dev.sera.node.updater.UpdateState

@Composable
fun DashboardScreen(
    settings: NodeSettings,
    snapshot: NodeRuntimeSnapshot,
    networkState: NetworkState,
    updateState: UpdateState,
    permissions: SystemPermissionState,
    ipLabels: Map<String, String> = emptyMap(),
    secretStorageState: SecretStorageRePairState = SecretStorageRePairState(),
    onStartNode: () -> Unit,
    onStopNode: () -> Unit,
    onPauseNode: () -> Unit,
    onResumeNode: () -> Unit,
    onOpenSettings: () -> Unit,
    onRequestBatteryOptimization: () -> Unit,
    onRequestInstallUnknownApps: () -> Unit,
    onRequestNotificationPermission: () -> Unit,
    onCheckAllUpdates: () -> Unit,
    onForceRefreshTools: () -> Unit,
    onInstallPendingUpdate: () -> Unit,
) {
    val scrollState = rememberScrollState()
    val effectiveTransport = remember(networkState, snapshot.transport) {
        if (networkState.isConnected) networkState.transport else snapshot.transport
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(scrollState)
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        val degradedSecretStorage = secretStorageState.storageState as? SecretStorageState.Degraded
        if (degradedSecretStorage != null) {
            SecretStorageWarningBannerCard(
                message = degradedSecretStorage.message,
                onOpenSettings = onOpenSettings,
            )
        }

        if (updateState.pendingConfirmIntent != null) {
            StagedUpdateBannerCard(
                versionName = updateState.availableAppUpdate?.versionName,
                onInstall = onInstallPendingUpdate,
            )
        }

        NodeControlCard(
            settings = settings,
            snapshot = snapshot,
            effectiveTransport = effectiveTransport,
            onStartNode = onStartNode,
            onStopNode = onStopNode,
            onPauseNode = onPauseNode,
            onResumeNode = onResumeNode,
            onOpenSettings = onOpenSettings,
        )

        SetupChecklistCard(
            settings = settings,
            permissions = permissions,
            onOpenSettings = onOpenSettings,
            onRequestBatteryOptimization = onRequestBatteryOptimization,
            onRequestNotificationPermission = onRequestNotificationPermission,
            onRequestInstallUnknownApps = onRequestInstallUnknownApps,
        )

        ActiveTasksCard(
            settings = settings,
            snapshot = snapshot,
            ipLabels = ipLabels,
        )

        VersionsAndUpdatesCard(
            settings = settings,
            updateState = updateState,
            onCheckAllUpdates = onCheckAllUpdates,
            onForceRefreshTools = onForceRefreshTools,
        )
    }
}
