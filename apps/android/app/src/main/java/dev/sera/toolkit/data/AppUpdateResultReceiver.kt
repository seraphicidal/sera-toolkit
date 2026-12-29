package dev.sera.toolkit.data

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import androidx.core.content.FileProvider
import androidx.core.content.IntentCompat
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.asSharedFlow
import java.io.File

sealed interface AppUpdateInstallEvent {
    val versionCode: Int

    data class PendingUserAction(
        override val versionCode: Int,
        val versionName: String?,
        val confirmIntent: Intent,
    ) : AppUpdateInstallEvent

    data class Succeeded(
        override val versionCode: Int,
        val versionName: String?,
    ) : AppUpdateInstallEvent

    data class Failed(
        override val versionCode: Int,
        val message: String,
        val cancelled: Boolean = false,
    ) : AppUpdateInstallEvent
}

object AppUpdateInstallBus {
    private val _events = MutableSharedFlow<AppUpdateInstallEvent>(
        replay = 0,
        extraBufferCapacity = 8,
    )
    val events: SharedFlow<AppUpdateInstallEvent> = _events.asSharedFlow()

    fun emit(event: AppUpdateInstallEvent) {
        _events.tryEmit(event)
    }
}

class AppUpdateResultReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
        val statusMessage = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE)
        val apkPath = intent.getStringExtra(EXTRA_APK_PATH)
        val versionCode = intent.getIntExtra(EXTRA_VERSION_CODE, 0)
        val versionName = intent.getStringExtra(EXTRA_VERSION_NAME)

        when (status) {
            PackageInstaller.STATUS_PENDING_USER_ACTION -> {
                val confirmIntent = IntentCompat.getParcelableExtra(
                    intent,
                    Intent.EXTRA_INTENT,
                    Intent::class.java,
                )
                if (confirmIntent != null) {
                    confirmIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    AppUpdateInstallBus.emit(
                        AppUpdateInstallEvent.PendingUserAction(
                            versionCode = versionCode,
                            versionName = versionName,
                            confirmIntent = confirmIntent,
                        ),
                    )
                    runCatching { context.startActivity(confirmIntent) }
                } else if (!apkPath.isNullOrBlank()) {
                    val fallbackIntent = buildSafeFallbackInstallIntent(context, apkPath)
                    if (fallbackIntent != null) {
                        AppUpdateInstallBus.emit(
                            AppUpdateInstallEvent.PendingUserAction(
                                versionCode = versionCode,
                                versionName = versionName,
                                confirmIntent = fallbackIntent,
                            ),
                        )
                        runCatching { context.startActivity(fallbackIntent) }
                    } else {
                        AppUpdateInstallBus.emit(
                            AppUpdateInstallEvent.Failed(
                                versionCode = versionCode,
                                message = "Could not open the Android installer for the update.",
                            ),
                        )
                    }
                } else {
                    AppUpdateInstallBus.emit(
                        AppUpdateInstallEvent.Failed(
                            versionCode = versionCode,
                            message = "Android requested install confirmation without a launch intent.",
                        ),
                    )
                }
            }

            PackageInstaller.STATUS_SUCCESS -> {
                if (!apkPath.isNullOrBlank()) {
                    runCatching { resolveSafeUpdateApk(context, apkPath)?.delete() }
                }
                AppUpdateInstallBus.emit(
                    AppUpdateInstallEvent.Succeeded(
                        versionCode = versionCode,
                        versionName = versionName,
                    ),
                )
            }

            PackageInstaller.STATUS_FAILURE_ABORTED -> {
                AppUpdateInstallBus.emit(
                    AppUpdateInstallEvent.Failed(
                        versionCode = versionCode,
                        message = "Update installation cancelled.",
                        cancelled = true,
                    ),
                )
            }

            else -> {
                if (!apkPath.isNullOrBlank()) {
                    runCatching { resolveSafeUpdateApk(context, apkPath)?.delete() }
                }
                val friendlyMessage = when (status) {
                    PackageInstaller.STATUS_FAILURE_STORAGE ->
                        "Not enough free storage to install this update."
                    PackageInstaller.STATUS_FAILURE_INCOMPATIBLE ->
                        "This update is not compatible with your device."
                    PackageInstaller.STATUS_FAILURE_CONFLICT ->
                        "Update conflicts with the installed app signature. Install from the GitHub release page instead."
                    else -> statusMessage?.trim()?.takeIf { it.isNotEmpty() }
                        ?: "Update installation failed (status $status)."
                }
                AppUpdateInstallBus.emit(
                    AppUpdateInstallEvent.Failed(
                        versionCode = versionCode,
                        message = friendlyMessage,
                        cancelled = false,
                    ),
                )
            }
        }
    }

    private fun buildSafeFallbackInstallIntent(context: Context, rawPath: String): Intent? {
        return runCatching {
            val apkFile = resolveSafeUpdateApk(context, rawPath) ?: return null
            val uri = FileProvider.getUriForFile(
                context,
                "${context.packageName}.fileprovider",
                apkFile,
            )
            Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, "application/vnd.android.package-archive")
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
        }.getOrNull()
    }

    internal fun resolveSafeUpdateApk(context: Context, rawPath: String): File? {
        val updatesRoot = File(context.applicationContext.filesDir, AppSelfUpdater.UPDATES_DIR_NAME).canonicalFile
        val candidate = File(rawPath).canonicalFile
        val rootPrefix = updatesRoot.path.trimEnd(File.separatorChar) + File.separatorChar
        if (!candidate.path.startsWith(rootPrefix)) return null
        if (!candidate.isFile) return null
        return candidate
    }

    companion object {
        const val EXTRA_APK_PATH = "dev.sera.toolkit.extra.APK_PATH"
        const val EXTRA_VERSION_CODE = "dev.sera.toolkit.extra.VERSION_CODE"
        const val EXTRA_VERSION_NAME = "dev.sera.toolkit.extra.VERSION_NAME"
    }
}
