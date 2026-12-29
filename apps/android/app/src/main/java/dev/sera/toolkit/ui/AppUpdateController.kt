package dev.sera.toolkit.ui

import android.app.Application
import android.content.Intent
import dev.sera.toolkit.BuildConfig
import dev.sera.toolkit.R
import dev.sera.toolkit.data.ApkDownloadOutcome
import dev.sera.toolkit.data.AppSelfUpdater
import dev.sera.toolkit.data.AppUpdateInstallBus
import dev.sera.toolkit.data.AppUpdateInstallEvent
import dev.sera.toolkit.data.GitHubUpdateChecker
import dev.sera.toolkit.data.UpdateCheckResult
import dev.sera.toolkit.domain.runCatchingCancellable
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

internal class AppUpdateController(
    private val application: Application,
    private val scope: CoroutineScope,
    private val preferences: MainViewModelPreferences,
    private val updateCheckerProvider: () -> GitHubUpdateChecker,
    private val appSelfUpdaterProvider: () -> AppSelfUpdater,
    private val resolveString: (Int, Array<out Any>) -> String,
    private val emitSnackbar: (String, Boolean) -> Unit,
) {
    private val updateChecker get() = updateCheckerProvider()
    private val appSelfUpdater get() = appSelfUpdaterProvider()

    private val _updateCheckState = MutableStateFlow<UpdateCheckState>(UpdateCheckState.Idle)
    val updateCheckState: StateFlow<UpdateCheckState> = _updateCheckState.asStateFlow()

    private val _updateInstallState = MutableStateFlow<AppUpdateInstallState>(AppUpdateInstallState.Idle)
    val updateInstallState: StateFlow<AppUpdateInstallState> = _updateInstallState.asStateFlow()

    private val _dismissedUpdateTag = MutableStateFlow<String?>(null)
    val dismissedUpdateTag: StateFlow<String?> = _dismissedUpdateTag.asStateFlow()

    private var updateCheckJob: Job? = null
    private var updateInstallJob: Job? = null
    private var awaitingInstallPermissionUpdate: UpdateCheckResult.UpdateAvailable? = null
    private var activeInstallUpdate: UpdateCheckResult.UpdateAvailable? = null

    fun observeInstallEvents() {
        scope.launch {
            AppUpdateInstallBus.events.collect { event ->
                val matchedUpdate = activeInstallUpdate
                    ?: ((_updateCheckState.value as? UpdateCheckState.Completed)?.result as? UpdateCheckResult.UpdateAvailable)
                when (event) {
                    is AppUpdateInstallEvent.PendingUserAction -> {
                        if (matchedUpdate != null) {
                            _updateInstallState.value = AppUpdateInstallState.PendingConfirmation(
                                update = matchedUpdate,
                                confirmIntent = event.confirmIntent,
                            )
                        }
                    }
                    is AppUpdateInstallEvent.Succeeded -> {
                        activeInstallUpdate = null
                        val versionLabel = event.versionName
                            ?.takeIf { it.isNotBlank() }
                            ?: matchedUpdate?.versionName
                            ?: event.versionCode.toString()
                        _updateInstallState.value = AppUpdateInstallState.Installed(versionLabel)
                        emitSnackbar(resolveString(R.string.about_update_installed, arrayOf(versionLabel)), false)
                    }
                    is AppUpdateInstallEvent.Failed -> {
                        activeInstallUpdate = null
                        if (event.cancelled) {
                            _updateInstallState.value = AppUpdateInstallState.Idle
                            emitSnackbar(resolveString(R.string.about_update_cancelled, emptyArray()), false)
                        } else if (matchedUpdate != null) {
                            _updateInstallState.value = AppUpdateInstallState.Error(
                                update = matchedUpdate,
                                message = event.message,
                            )
                        } else {
                            _updateInstallState.value = AppUpdateInstallState.Idle
                            emitSnackbar(event.message, false)
                        }
                    }
                }
            }
        }
    }

    fun checkForUpdates(silent: Boolean = false) {
        updateCheckJob?.cancel()
        updateCheckJob = scope.launch {
            if (silent) {
                delay(STARTUP_UPDATE_CHECK_DELAY_MS)
                val lastCheck = preferences.settings.first().lastUpdateCheckAtMs
                if (lastCheck > 0L && System.currentTimeMillis() - lastCheck < UPDATE_CHECK_COOLDOWN_MS) {
                    return@launch
                }
            } else {
                _updateCheckState.value = UpdateCheckState.Checking
            }
            val result = withContext(Dispatchers.IO) {
                updateChecker.checkForUpdates(
                    currentVersionName = BuildConfig.VERSION_NAME,
                    currentVersionCode = BuildConfig.VERSION_CODE,
                )
            }
            if (result !is UpdateCheckResult.Error) {
                runCatchingCancellable {
                    preferences.setLastUpdateCheckAtMs(System.currentTimeMillis())
                }
            }
            if (silent && result is UpdateCheckResult.Error) {
                return@launch
            }
            if (!silent && result is UpdateCheckResult.UpdateAvailable) {
                _dismissedUpdateTag.value = null
            }
            _updateCheckState.value = UpdateCheckState.Completed(result)
        }
    }

    fun dismissUpdateBanner(tagName: String) {
        _dismissedUpdateTag.value = tagName
    }

    fun requestOrStartInAppUpdate(update: UpdateCheckResult.UpdateAvailable): Intent? {
        val currentState = _updateInstallState.value
        if (
            currentState is AppUpdateInstallState.Downloading ||
            currentState is AppUpdateInstallState.Verifying ||
            currentState is AppUpdateInstallState.Installing
        ) {
            return null
        }

        if (!update.canInstallInApp) {
            _updateInstallState.value = AppUpdateInstallState.Error(
                update = update,
                message = "In-app update metadata is missing for this release. Use the release page instead.",
            )
            return null
        }

        if (!appSelfUpdater.canInstallPackages(application)) {
            awaitingInstallPermissionUpdate = update
            _updateInstallState.value = AppUpdateInstallState.NeedsPermission(update)
            return appSelfUpdater.createInstallUnknownAppsIntent(application)
        }

        awaitingInstallPermissionUpdate = null
        launchDownloadAndInstall(update)
        return null
    }

    fun onResumeAfterInstallPermissionCheck() {
        val pending = awaitingInstallPermissionUpdate ?: return
        if (appSelfUpdater.canInstallPackages(application)) {
            awaitingInstallPermissionUpdate = null
            launchDownloadAndInstall(pending)
        }
    }

    fun cancelInAppUpdate() {
        updateInstallJob?.cancel()
        updateInstallJob = null
        awaitingInstallPermissionUpdate = null
        activeInstallUpdate = null
        _updateInstallState.value = AppUpdateInstallState.Idle
    }

    private fun launchDownloadAndInstall(update: UpdateCheckResult.UpdateAvailable) {
        val apkUrl = update.apkUrl ?: return
        val expectedSha256 = update.apkSha256 ?: return
        val versionCode = update.versionCode ?: return

        updateInstallJob?.cancel()
        activeInstallUpdate = update
        updateInstallJob = scope.launch {
            _updateInstallState.value = AppUpdateInstallState.Downloading(
                update = update,
                bytesDownloaded = 0L,
                totalBytes = update.apkSizeBytes,
            )

            try {
                val outcome = appSelfUpdater.downloadAndVerifyApk(
                    apkUrl = apkUrl,
                    expectedSha256 = expectedSha256,
                    versionCode = versionCode,
                    updatesDir = appSelfUpdater.updatesDirectory(application),
                    userAgentVersion = BuildConfig.VERSION_NAME,
                    onProgress = { downloaded, total ->
                        _updateInstallState.value = AppUpdateInstallState.Downloading(
                            update = update,
                            bytesDownloaded = downloaded,
                            totalBytes = total ?: update.apkSizeBytes,
                        )
                    },
                    onVerifying = {
                        _updateInstallState.value = AppUpdateInstallState.Verifying(update)
                    },
                )

                when (outcome) {
                    is ApkDownloadOutcome.Failed -> {
                        activeInstallUpdate = null
                        _updateInstallState.value = AppUpdateInstallState.Error(
                            update = update,
                            message = outcome.reason,
                        )
                    }
                    is ApkDownloadOutcome.Verified -> {
                        _updateInstallState.value = AppUpdateInstallState.Installing(update)
                        val committed = appSelfUpdater.installApkWithPackageInstaller(
                            context = application,
                            apkFile = outcome.file,
                            expectedVersionCode = versionCode,
                            versionName = update.versionName,
                        )
                        if (!committed) {
                            activeInstallUpdate = null
                            _updateInstallState.value = AppUpdateInstallState.Error(
                                update = update,
                                message = "Could not start the Android package installer.",
                            )
                        }
                    }
                }
            } catch (cancelled: CancellationException) {
                activeInstallUpdate = null
                throw cancelled
            } catch (_: Exception) {
                activeInstallUpdate = null
                _updateInstallState.value = AppUpdateInstallState.Error(
                    update = update,
                    message = "Update failed unexpectedly.",
                )
            }
        }
    }

    companion object {
        private const val STARTUP_UPDATE_CHECK_DELAY_MS = 3_000L
        private const val UPDATE_CHECK_COOLDOWN_MS = 12L * 60L * 60L * 1_000L
    }
}
