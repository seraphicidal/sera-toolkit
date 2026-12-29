package dev.sera.toolkit

import android.Manifest
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.viewModels
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.Download
import androidx.compose.material.icons.rounded.Home
import androidx.compose.material.icons.rounded.Info
import androidx.compose.material.icons.rounded.Settings
import androidx.compose.material.icons.rounded.SystemUpdate
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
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
import androidx.compose.material3.TextButton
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
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.navigation.NavGraph.Companion.findStartDestination
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.currentBackStackEntryAsState
import androidx.navigation.compose.rememberNavController
import dev.sera.toolkit.data.DeviceDownloadManager
import dev.sera.toolkit.data.UpdateCheckResult
import dev.sera.toolkit.data.UserSettings
import dev.sera.toolkit.domain.Formatters
import dev.sera.toolkit.domain.HealthLight
import dev.sera.toolkit.domain.HealthModel
import dev.sera.toolkit.domain.HealthState
import dev.sera.toolkit.model.ServiceInfo
import dev.sera.toolkit.ui.AboutScreen
import dev.sera.toolkit.ui.AppUpdateInstallState
import dev.sera.toolkit.ui.DownloadsScreen
import dev.sera.toolkit.ui.HomeScreen
import dev.sera.toolkit.ui.MainViewModel
import dev.sera.toolkit.ui.PendingMainDownloadAction
import dev.sera.toolkit.ui.SettingsScreen
import dev.sera.toolkit.ui.UpdateCheckState
import dev.sera.toolkit.ui.theme.LocalSeraPalette
import dev.sera.toolkit.ui.theme.SeraTheme
import dev.sera.toolkit.ui.theme.isSeraDarkTheme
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

class MainActivity : ComponentActivity() {
    private val viewModel: MainViewModel by viewModels()
    private val pendingTabRoute = MutableStateFlow<String?>(null)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        if (savedInstanceState == null) {
            consumeIntentTab(intent)
        }

        setContent {
            val settings by viewModel.settings.collectAsStateWithLifecycle()
            val useDark = isSeraDarkTheme(settings.themePreference)

            DisposableEffect(useDark) {
                val barStyle = if (useDark) {
                    SystemBarStyle.dark(Color.TRANSPARENT)
                } else {
                    SystemBarStyle.light(Color.TRANSPARENT, Color.argb(0x80, 0x1b, 0x1b, 0x1b))
                }
                enableEdgeToEdge(
                    statusBarStyle = barStyle,
                    navigationBarStyle = barStyle,
                )
                onDispose {}
            }

            SeraTheme(preference = settings.themePreference) {
                MainAppShell(
                    viewModel = viewModel,
                    pendingTabRoute = pendingTabRoute,
                    onReadClipboard = ::readClipboardText,
                    onOpenExternalUrl = ::openExternalUrl,
                    onOpenLocalFile = ::openLocalFile,
                    onShareLocalFile = ::shareLocalFile,
                )
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        consumeIntentTab(intent)
    }

    private fun consumeIntentTab(intent: Intent?) {
        val tab = intent?.getStringExtra(EXTRA_INITIAL_TAB)
        if (!tab.isNullOrBlank()) {
            pendingTabRoute.value = tab
        }
    }

    private fun readClipboardText(): String? {
        return runCatching {
            val clipboard = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
            clipboard.primaryClip
                ?.takeIf { it.itemCount > 0 }
                ?.getItemAt(0)
                ?.coerceToText(this)
                ?.toString()
        }.getOrNull()
    }

    private fun openExternalUrl(rawUrl: String) {
        val parsed = runCatching { Uri.parse(rawUrl) }.getOrNull()
        val scheme = parsed?.scheme?.lowercase()
        if (parsed == null || (scheme != "http" && scheme != "https")) {
            viewModel.emitSnackbar(getString(R.string.about_open_link_failed))
            return
        }
        val viewIntent = Intent(Intent.ACTION_VIEW, parsed).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        runCatching { startActivity(viewIntent) }.onFailure {
            viewModel.emitSnackbar(getString(R.string.about_open_link_failed))
        }
    }

    private fun openLocalFile(uri: Uri, mimeType: String?) {
        if (!DeviceDownloadManager.openFile(this, uri, mimeType)) {
            viewModel.emitSnackbar(getString(R.string.downloads_open_file_failed))
        }
    }

    private fun shareLocalFile(uri: Uri, mimeType: String?) {
        if (!DeviceDownloadManager.shareFile(this, uri, mimeType)) {
            viewModel.emitSnackbar(getString(R.string.downloads_share_file_failed))
        }
    }

    companion object {
        const val EXTRA_INITIAL_TAB = "extra_initial_tab"
        const val TAB_HOME = "home"
        const val TAB_DOWNLOADS = "downloads"
        const val TAB_SETTINGS = "settings"
        const val TAB_ABOUT = "about"
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun MainAppShell(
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

@Composable
private fun UpdateAvailableBanner(
    update: UpdateCheckResult.UpdateAvailable,
    installState: AppUpdateInstallState,
    onUpdateClick: () -> Unit,
    onCancelClick: () -> Unit,
    onLaunchPendingInstall: (Intent) -> Unit,
    onDismiss: () -> Unit,
) {
    val palette = LocalSeraPalette.current
    val isError = installState is AppUpdateInstallState.Error
    val containerColor = if (isError) palette.dangerWash else palette.accentWash
    val accentTint = if (isError) palette.danger else palette.accent

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(containerColor)
            .padding(horizontal = 14.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Icon(
                imageVector = Icons.Rounded.SystemUpdate,
                contentDescription = null,
                tint = accentTint,
                modifier = Modifier.size(18.dp),
            )
            Column(modifier = Modifier.weight(1f)) {
                val primaryText = when (installState) {
                    is AppUpdateInstallState.Downloading -> {
                        val total = installState.totalBytes
                        if (total != null && total > 0L) {
                            stringResource(
                                R.string.about_update_downloading_progress,
                                Formatters.formatBytes(installState.bytesDownloaded),
                                Formatters.formatBytes(total),
                            )
                        } else {
                            stringResource(R.string.about_update_downloading)
                        }
                    }
                    is AppUpdateInstallState.Verifying -> stringResource(R.string.about_update_verifying)
                    is AppUpdateInstallState.Installing -> stringResource(R.string.about_update_installing)
                    is AppUpdateInstallState.NeedsPermission -> stringResource(R.string.about_update_grant_permission)
                    is AppUpdateInstallState.PendingConfirmation -> stringResource(
                        R.string.about_update_confirm_hint,
                        update.versionName,
                    )
                    is AppUpdateInstallState.Error -> installState.message
                    is AppUpdateInstallState.Idle,
                    is AppUpdateInstallState.Installed,
                    -> stringResource(R.string.about_update_banner_title, update.versionName)
                }
                Text(
                    text = primaryText,
                    style = MaterialTheme.typography.bodyMedium,
                    fontWeight = FontWeight.Medium,
                    color = if (isError) palette.danger else palette.ink,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }

            when (installState) {
                is AppUpdateInstallState.Downloading,
                is AppUpdateInstallState.Verifying,
                is AppUpdateInstallState.Installing,
                -> {
                    TextButton(onClick = onCancelClick) {
                        Text(text = stringResource(R.string.action_cancel))
                    }
                }
                is AppUpdateInstallState.PendingConfirmation -> {
                    TextButton(onClick = { onLaunchPendingInstall(installState.confirmIntent) }) {
                        Text(text = stringResource(R.string.about_update_tap_to_install))
                    }
                }
                is AppUpdateInstallState.NeedsPermission -> {
                    TextButton(onClick = onUpdateClick) {
                        Text(text = stringResource(R.string.about_update_grant_permission))
                    }
                }
                is AppUpdateInstallState.Error -> {
                    TextButton(onClick = onUpdateClick) {
                        Text(text = stringResource(R.string.action_retry))
                    }
                    IconButton(
                        onClick = onDismiss,
                        modifier = Modifier.size(32.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Close,
                            contentDescription = stringResource(R.string.action_dismiss),
                            tint = palette.inkMuted,
                            modifier = Modifier.size(18.dp),
                        )
                    }
                }
                AppUpdateInstallState.Idle,
                is AppUpdateInstallState.Installed,
                -> {
                    TextButton(onClick = onUpdateClick) {
                        Text(text = stringResource(R.string.about_update_banner_action))
                    }
                    IconButton(
                        onClick = onDismiss,
                        modifier = Modifier.size(32.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Close,
                            contentDescription = stringResource(R.string.action_dismiss),
                            tint = palette.inkMuted,
                            modifier = Modifier.size(18.dp),
                        )
                    }
                }
            }
        }

        when (installState) {
            is AppUpdateInstallState.Downloading -> {
                val total = installState.totalBytes
                if (total != null && total > 0L) {
                    val fraction = (installState.bytesDownloaded.toFloat() / total.toFloat()).coerceIn(0f, 1f)
                    LinearProgressIndicator(
                        progress = { fraction },
                        modifier = Modifier.fillMaxWidth(),
                        color = palette.accent,
                        trackColor = palette.surface,
                    )
                } else {
                    LinearProgressIndicator(
                        modifier = Modifier.fillMaxWidth(),
                        color = palette.accent,
                        trackColor = palette.surface,
                    )
                }
            }
            is AppUpdateInstallState.Verifying,
            is AppUpdateInstallState.Installing,
            -> {
                LinearProgressIndicator(
                    modifier = Modifier.fillMaxWidth(),
                    color = palette.accent,
                    trackColor = palette.surface,
                )
            }
            else -> Unit
        }
    }
}

@Composable
private fun ServerStatusPill(
    healthState: HealthState,
    onClick: () -> Unit,
) {
    val palette = LocalSeraPalette.current
    val dotColor = when (healthState.light) {
        HealthLight.GREEN -> palette.success
        HealthLight.AMBER -> palette.warning
        HealthLight.RED -> palette.danger
        HealthLight.UNKNOWN -> palette.inkFaint
    }

    Row(
        modifier = Modifier
            .padding(end = 12.dp)
            .clip(RoundedCornerShape(999.dp))
            .background(palette.sunken)
            .clickable(onClick = onClick)
            .padding(horizontal = 10.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Box(
            modifier = Modifier
                .size(8.dp)
                .clip(CircleShape)
                .background(dotColor),
        )
        Text(
            text = HealthModel.headlineHealth(healthState),
            style = MaterialTheme.typography.labelSmall,
            color = palette.inkMuted,
        )
    }
}

@Composable
private fun ServerStatusDialog(
    healthState: HealthState,
    serviceInfo: ServiceInfo?,
    onRefresh: () -> Unit,
    onDismiss: () -> Unit,
) {
    val palette = LocalSeraPalette.current
    val lines = remember(healthState) { HealthModel.describeHealth(healthState) }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(text = stringResource(R.string.status_dialog_title)) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                lines.forEach { line ->
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        val lineDotColor = when {
                            line.pending && healthState.failures > 0 -> palette.warning
                            line.pending -> palette.inkFaint
                            line.ok -> palette.success
                            else -> palette.danger
                        }
                        Box(
                            modifier = Modifier
                                .size(8.dp)
                                .clip(CircleShape)
                                .background(lineDotColor),
                        )
                        Column {
                            Text(
                                text = line.label,
                                style = MaterialTheme.typography.bodyMedium,
                                color = palette.ink,
                            )
                            Text(
                                text = line.note,
                                style = MaterialTheme.typography.labelSmall,
                                color = palette.inkMuted,
                            )
                        }
                    }
                }

                val limits = serviceInfo?.limits
                if (limits != null) {
                    HorizontalDivider(color = palette.line)
                    Text(
                        text = stringResource(R.string.status_server_limits_heading).uppercase(),
                        style = MaterialTheme.typography.labelSmall,
                        color = palette.inkFaint,
                    )
                    Text(
                        text = stringResource(
                            R.string.status_limit_file_size,
                            Formatters.formatBytes(limits.maxFilesizeBytes),
                        ),
                        style = MaterialTheme.typography.bodyMedium,
                        color = palette.inkMuted,
                    )
                    Text(
                        text = stringResource(
                            R.string.status_limit_duration,
                            Formatters.formatLimitDuration(limits.maxDurationSeconds),
                        ),
                        style = MaterialTheme.typography.bodyMedium,
                        color = palette.inkMuted,
                    )
                    Text(
                        text = stringResource(
                            R.string.status_limit_items,
                            limits.maxItemsPerJob,
                        ),
                        style = MaterialTheme.typography.bodyMedium,
                        color = palette.inkMuted,
                    )
                    Text(
                        text = stringResource(
                            R.string.status_limit_retention,
                            Formatters.formatLimitDuration(limits.retentionSeconds),
                        ),
                        style = MaterialTheme.typography.bodyMedium,
                        color = palette.inkMuted,
                    )
                }
            }
        },
        confirmButton = {
            TextButton(onClick = onDismiss) {
                Text(text = stringResource(R.string.action_close))
            }
        },
        dismissButton = {
            TextButton(onClick = onRefresh) {
                Text(text = stringResource(R.string.status_refresh))
            }
        },
    )
}
