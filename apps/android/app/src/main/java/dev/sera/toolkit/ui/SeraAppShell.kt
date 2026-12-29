package dev.sera.toolkit.ui

import android.Manifest
import android.content.Intent
import android.content.res.Configuration
import android.net.Uri
import android.os.Build
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Download
import androidx.compose.material.icons.rounded.Home
import androidx.compose.material.icons.rounded.Info
import androidx.compose.material.icons.rounded.Settings
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.NavigationRail
import androidx.compose.material3.NavigationRailItem
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarDuration
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.SnackbarResult
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.material3.VerticalDivider
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.movableContentOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.navigation.NavGraph.Companion.findStartDestination
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.currentBackStackEntryAsState
import androidx.navigation.compose.rememberNavController
import dev.sera.toolkit.MainActivity
import dev.sera.toolkit.R
import dev.sera.toolkit.data.DeviceDownloadManager
import dev.sera.toolkit.data.UpdateCheckResult
import dev.sera.toolkit.data.UserSettings
import dev.sera.toolkit.ui.theme.LocalSeraPalette
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch

private enum class AppDestination(
    val route: String,
    val labelRes: Int,
    val icon: ImageVector,
) {
    HOME(MainActivity.TAB_HOME, R.string.tab_home, Icons.Rounded.Home),
    DOWNLOADS(MainActivity.TAB_DOWNLOADS, R.string.tab_downloads, Icons.Rounded.Download),
    SETTINGS(MainActivity.TAB_SETTINGS, R.string.tab_settings, Icons.Rounded.Settings),
    ABOUT(MainActivity.TAB_ABOUT, R.string.tab_about, Icons.Rounded.Info),
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun MainAppShell(
    viewModel: MainViewModel,
    pendingTabRoute: MutableStateFlow<String?>,
    onReadClipboard: () -> String?,
    onOpenExternalUrl: (String) -> Unit,
    onOpenLocalFile: (Uri, String?) -> Unit,
    onShareLocalFile: (Uri, String?) -> Unit,
) {
    val context = LocalContext.current
    val palette = LocalSeraPalette.current
    val configuration = LocalConfiguration.current
    val useRail = configuration.screenWidthDp >= 600 ||
        configuration.orientation == Configuration.ORIENTATION_LANDSCAPE

    val navController = rememberNavController()
    val backStackEntry by navController.currentBackStackEntryAsState()
    val currentRoute = backStackEntry?.destination?.route ?: AppDestination.HOME.route

    val activeDownloadCount by viewModel.activeDownloadCount.collectAsStateWithLifecycle()
    val updateCheckState by viewModel.updateCheckState.collectAsStateWithLifecycle()
    val updateInstallState by viewModel.updateInstallState.collectAsStateWithLifecycle()
    val dismissedUpdateTag by viewModel.dismissedUpdateTag.collectAsStateWithLifecycle()
    val availableUpdate =
        (updateCheckState as? UpdateCheckState.Completed)?.result as? UpdateCheckResult.UpdateAvailable
    val hasAvailableUpdate = availableUpdate != null && updateInstallState !is AppUpdateInstallState.Installed

    val lifecycleOwner = LocalLifecycleOwner.current
    DisposableEffect(lifecycleOwner, viewModel) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) {
                viewModel.onResumeAfterInstallPermissionCheck()
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose {
            lifecycleOwner.lifecycle.removeObserver(observer)
        }
    }

    val onStartInAppUpdate: (UpdateCheckResult.UpdateAvailable) -> Unit = remember(viewModel, context) {
        { update ->
            val permissionIntent = viewModel.requestOrStartInAppUpdate(update)
            if (permissionIntent != null) {
                runCatching { context.startActivity(permissionIntent) }.onFailure {
                    viewModel.emitSnackbar("Could not open Android install permission settings.")
                }
            }
        }
    }

    val onLaunchPendingInstall: (Intent) -> Unit = remember(viewModel, context) {
        { intent ->
            runCatching { context.startActivity(intent) }.onFailure {
                viewModel.emitSnackbar("Could not open the Android installer.")
            }
        }
    }

    val snackbarHostState = remember { SnackbarHostState() }
    var showHealthDialog by rememberSaveable { mutableStateOf(false) }
    val permissionScope = rememberCoroutineScope()

    fun executeDownloadAction(action: PendingMainDownloadAction) {
        when (action) {
            PendingMainDownloadAction.CurrentSelection -> viewModel.enqueueCurrentSelection()
            PendingMainDownloadAction.Batch -> viewModel.enqueueBatchUrls()
            is PendingMainDownloadAction.Retry -> viewModel.retryDownload(action.taskId)
        }
    }

    val permissionLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.RequestMultiplePermissions(),
    ) {
        val action = viewModel.consumePendingDownloadAction()
        if (action != null) {
            executeDownloadAction(action)
        }
    }

    fun launchPermissionsOrExecute(action: PendingMainDownloadAction, resolvedSettings: UserSettings) {
        val needed = buildList {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
                !resolvedSettings.notificationsPrompted &&
                !DeviceDownloadManager.canPostNotifications(context)
            ) {
                add(Manifest.permission.POST_NOTIFICATIONS)
            }
            if (DeviceDownloadManager.needsLegacyStoragePermission(context)) {
                add(Manifest.permission.WRITE_EXTERNAL_STORAGE)
            }
        }
        if (needed.isEmpty()) {
            executeDownloadAction(action)
        } else {
            if (Manifest.permission.POST_NOTIFICATIONS in needed) {
                viewModel.markNotificationsPrompted()
            }
            viewModel.setPendingDownloadAction(action)
            permissionLauncher.launch(needed.toTypedArray())
        }
    }

    fun runWithDownloadPermissions(action: PendingMainDownloadAction) {
        val loaded = viewModel.loadedSettings.value
        if (loaded == null) {
            permissionScope.launch {
                val resolved = viewModel.loadedSettings.filterNotNull().first()
                launchPermissionsOrExecute(action, resolved)
            }
        } else {
            launchPermissionsOrExecute(action, loaded)
        }
    }

    fun navigateToTab(route: String) {
        navController.navigate(route) {
            popUpTo(navController.graph.findStartDestination().id) {
                saveState = true
            }
            launchSingleTop = true
            restoreState = true
        }
    }

    val requestedTab by pendingTabRoute.collectAsStateWithLifecycle()
    LaunchedEffect(requestedTab) {
        val route = requestedTab
        if (route != null && AppDestination.entries.any { it.route == route }) {
            pendingTabRoute.value = null
            navigateToTab(route)
        }
    }

    val viewDownloadsLabel = stringResource(R.string.home_view_downloads)
    LaunchedEffect(viewModel) {
        viewModel.snackbarEvents.collect { event ->
            snackbarHostState.currentSnackbarData?.dismiss()
            val result = snackbarHostState.showSnackbar(
                message = event.message,
                actionLabel = if (event.openDownloadsAction) viewDownloadsLabel else null,
                duration = SnackbarDuration.Short,
            )
            if (result == SnackbarResult.ActionPerformed && event.openDownloadsAction) {
                navigateToTab(AppDestination.DOWNLOADS.route)
            }
        }
    }

    val onOpenHealthDialog = remember { { showHealthDialog = true } }
    val onDismissHealthDialog = remember { { showHealthDialog = false } }
    val onRefreshHealth = remember(viewModel) { { viewModel.refreshServerStatus(manual = true) } }

    if (showHealthDialog) {
        val dialogHealthState by viewModel.healthState.collectAsStateWithLifecycle()
        val dialogServiceInfo by viewModel.serviceInfo.collectAsStateWithLifecycle()
        ServerStatusDialog(
            healthState = dialogHealthState,
            serviceInfo = dialogServiceInfo,
            onRefresh = onRefreshHealth,
            onDismiss = onDismissHealthDialog,
        )
    }

    val currentDestination = AppDestination.entries.firstOrNull { it.route == currentRoute } ?: AppDestination.HOME
    val topBarContent: @Composable () -> Unit = {
        Column {
            TopAppBar(
                title = {
                    val label = stringResource(currentDestination.labelRes)
                    Text(
                        text = if (currentDestination == AppDestination.HOME) {
                            stringResource(R.string.app_name)
                        } else {
                            label
                        },
                        style = MaterialTheme.typography.titleLarge,
                    )
                },
                actions = {
                    val topBarHealthState by viewModel.healthState.collectAsStateWithLifecycle()
                    ServerStatusPill(
                        healthState = topBarHealthState,
                        onClick = onOpenHealthDialog,
                    )
                },
                colors = TopAppBarDefaults.topAppBarColors(
                    containerColor = palette.canvas,
                    titleContentColor = palette.ink,
                ),
            )
            HorizontalDivider(color = palette.line)
            if (
                availableUpdate != null &&
                currentDestination != AppDestination.ABOUT &&
                updateInstallState !is AppUpdateInstallState.Installed &&
                (dismissedUpdateTag != availableUpdate.tagName || updateInstallState !is AppUpdateInstallState.Idle)
            ) {
                UpdateAvailableBanner(
                    update = availableUpdate,
                    installState = updateInstallState,
                    onUpdateClick = {
                        if (availableUpdate.canInstallInApp) {
                            onStartInAppUpdate(availableUpdate)
                        } else {
                            onOpenExternalUrl(availableUpdate.htmlUrl)
                        }
                    },
                    onCancelClick = viewModel::cancelInAppUpdate,
                    onLaunchPendingInstall = onLaunchPendingInstall,
                    onDismiss = { viewModel.dismissUpdateBanner(availableUpdate.tagName) },
                )
                HorizontalDivider(color = palette.line)
            }
        }
    }

    val currentOnReadClipboardState = rememberUpdatedState(onReadClipboard)
    val currentOnOpenExternalUrlState = rememberUpdatedState(onOpenExternalUrl)
    val currentOnOpenLocalFileState = rememberUpdatedState(onOpenLocalFile)
    val currentOnShareLocalFileState = rememberUpdatedState(onShareLocalFile)
    val currentRunWithDownloadPermissionsState = rememberUpdatedState(::runWithDownloadPermissions)

    val onPasteClick = remember(viewModel) {
        { viewModel.pasteUrl(currentOnReadClipboardState.value()) }
    }
    val onDownloadClick = remember {
        { currentRunWithDownloadPermissionsState.value(PendingMainDownloadAction.CurrentSelection) }
    }
    val onQueueBatchClick = remember {
        { currentRunWithDownloadPermissionsState.value(PendingMainDownloadAction.Batch) }
    }
    val onRetryTask = remember {
        { taskId: String ->
            currentRunWithDownloadPermissionsState.value(PendingMainDownloadAction.Retry(taskId))
        }
    }
    val onOpenFile = remember {
        { uri: Uri, mime: String? -> currentOnOpenLocalFileState.value(uri, mime) }
    }
    val onShareFile = remember {
        { uri: Uri, mime: String? -> currentOnShareLocalFileState.value(uri, mime) }
    }
    val onOpenExternal = remember {
        { url: String -> currentOnOpenExternalUrlState.value(url) }
    }

    val navContent = remember(navController, viewModel) {
        movableContentOf<Modifier> { contentModifier ->
            NavHost(
                navController = navController,
                startDestination = AppDestination.HOME.route,
                modifier = contentModifier.fillMaxSize(),
                enterTransition = { EnterTransition.None },
                exitTransition = { ExitTransition.None },
                popEnterTransition = { EnterTransition.None },
                popExitTransition = { ExitTransition.None },
            ) {
                composable(AppDestination.HOME.route) {
                    val homeState by viewModel.homeState.collectAsStateWithLifecycle()
                    val settings by viewModel.settings.collectAsStateWithLifecycle()
                    val serviceInfo by viewModel.serviceInfo.collectAsStateWithLifecycle()
                    HomeScreen(
                        state = homeState,
                        serverUrl = settings.serverUrl,
                        serviceInfo = serviceInfo,
                        maxItemsPerJob = viewModel.maxItemsPerJob,
                        onUrlChange = viewModel::updateUrlInput,
                        onPasteClick = onPasteClick,
                        onAnalyzeClick = viewModel::analyzeCurrentUrl,
                        onClearClick = viewModel::clearHome,
                        onDismissError = viewModel::dismissError,
                        onSelectKind = viewModel::selectKind,
                        onSelectLabel = viewModel::selectLabel,
                        onToggleItem = viewModel::toggleItem,
                        onSelectItems = viewModel::selectItems,
                        onPackagingChange = viewModel::updatePackaging,
                        onFilenameChange = viewModel::updateFilename,
                        onToggleAdvanced = viewModel::toggleAdvanced,
                        onTrimStartChange = viewModel::updateTrimStart,
                        onTrimEndChange = viewModel::updateTrimEnd,
                        onSubtitleTrackChange = viewModel::updateSubtitleTrack,
                        onSubtitleFormatChange = viewModel::updateSubtitleFormat,
                        onSubtitlesOnlyChange = viewModel::updateSubtitlesOnly,
                        onDownloadClick = onDownloadClick,
                        onQueueBatchClick = onQueueBatchClick,
                    )
                }
                composable(AppDestination.DOWNLOADS.route) {
                    val tasks by viewModel.tasks.collectAsStateWithLifecycle()
                    val history by viewModel.history.collectAsStateWithLifecycle()
                    DownloadsScreen(
                        tasks = tasks,
                        history = history,
                        onCancelTask = viewModel::cancelDownload,
                        onRetryTask = onRetryTask,
                        onRemoveFailedTask = viewModel::removeFailedTask,
                        onOpenFile = onOpenFile,
                        onShareFile = onShareFile,
                        onRemoveHistoryEntry = viewModel::removeHistoryEntry,
                        onClearHistory = viewModel::clearHistory,
                    )
                }
                composable(AppDestination.SETTINGS.route) {
                    val settings by viewModel.settings.collectAsStateWithLifecycle()
                    val connectionTestState by viewModel.connectionTestState.collectAsStateWithLifecycle()
                    SettingsScreen(
                        settings = settings,
                        connectionTestState = connectionTestState,
                        onSaveServerUrl = viewModel::saveServerUrl,
                        onResetServerUrl = viewModel::resetServerUrl,
                        onTestConnection = viewModel::testConnection,
                        onThemeChange = viewModel::setThemePreference,
                        onPreferredKindChange = viewModel::setPreferredKind,
                        onQuickDownloadChange = viewModel::setQuickDownload,
                        onWifiOnlyChange = viewModel::setWifiOnly,
                    )
                }
                composable(AppDestination.ABOUT.route) {
                    val settings by viewModel.settings.collectAsStateWithLifecycle()
                    val aboutUpdateCheckState by viewModel.updateCheckState.collectAsStateWithLifecycle()
                    val aboutUpdateInstallState by viewModel.updateInstallState.collectAsStateWithLifecycle()
                    AboutScreen(
                        serverUrl = settings.serverUrl,
                        updateCheckState = aboutUpdateCheckState,
                        updateInstallState = aboutUpdateInstallState,
                        onCheckForUpdates = { viewModel.checkForUpdates(silent = false) },
                        onStartInAppUpdate = onStartInAppUpdate,
                        onCancelInAppUpdate = viewModel::cancelInAppUpdate,
                        onLaunchPendingInstall = onLaunchPendingInstall,
                        onOpenExternalUrl = onOpenExternal,
                    )
                }
            }
        }
    }

    if (useRail) {
        Row(
            modifier = Modifier
                .fillMaxSize()
                .background(palette.canvas),
        ) {
            NavigationRail(
                containerColor = palette.surface,
                contentColor = palette.ink,
                modifier = Modifier
                    .fillMaxHeight()
                    .windowInsetsPadding(
                        WindowInsets.safeDrawing.only(WindowInsetsSides.Vertical + WindowInsetsSides.Start),
                    ),
            ) {
                Spacer(modifier = Modifier.weight(1f))
                AppDestination.entries.forEach { dest ->
                    NavigationRailItem(
                        selected = currentRoute == dest.route,
                        onClick = { navigateToTab(dest.route) },
                        icon = {
                            DestinationIcon(
                                dest = dest,
                                activeCount = activeDownloadCount,
                                hasUpdate = hasAvailableUpdate,
                            )
                        },
                        label = { Text(text = stringResource(dest.labelRes)) },
                    )
                }
                Spacer(modifier = Modifier.weight(1f))
            }
            VerticalDivider(color = palette.line)
            Scaffold(
                modifier = Modifier.weight(1f),
                containerColor = palette.canvas,
                contentWindowInsets = WindowInsets.safeDrawing.only(
                    WindowInsetsSides.Vertical + WindowInsetsSides.End,
                ),
                snackbarHost = { SnackbarHost(snackbarHostState) },
                topBar = topBarContent,
            ) { innerPadding ->
                navContent(Modifier.padding(innerPadding))
            }
        }
    } else {
        Scaffold(
            containerColor = palette.canvas,
            contentWindowInsets = WindowInsets.safeDrawing,
            snackbarHost = { SnackbarHost(snackbarHostState) },
            topBar = topBarContent,
            bottomBar = {
                Column {
                    HorizontalDivider(color = palette.line)
                    NavigationBar(containerColor = palette.surface) {
                        AppDestination.entries.forEach { dest ->
                            NavigationBarItem(
                                selected = currentRoute == dest.route,
                                onClick = { navigateToTab(dest.route) },
                                icon = {
                                    DestinationIcon(
                                        dest = dest,
                                        activeCount = activeDownloadCount,
                                        hasUpdate = hasAvailableUpdate,
                                    )
                                },
                                label = { Text(text = stringResource(dest.labelRes)) },
                            )
                        }
                    }
                }
            },
        ) { innerPadding ->
            navContent(Modifier.padding(innerPadding))
        }
    }
}

@Composable
private fun DestinationIcon(
    dest: AppDestination,
    activeCount: Int,
    hasUpdate: Boolean,
) {
    val label = stringResource(dest.labelRes)
    val palette = LocalSeraPalette.current
    when {
        dest == AppDestination.DOWNLOADS && activeCount > 0 -> {
            BadgedBox(
                badge = {
                    Badge { Text(text = activeCount.toString()) }
                },
            ) {
                Icon(imageVector = dest.icon, contentDescription = label)
            }
        }
        dest == AppDestination.ABOUT && hasUpdate -> {
            BadgedBox(
                badge = {
                    Badge(containerColor = palette.accent)
                },
            ) {
                Icon(imageVector = dest.icon, contentDescription = label)
            }
        }
        else -> {
            Icon(imageVector = dest.icon, contentDescription = label)
        }
    }
}
