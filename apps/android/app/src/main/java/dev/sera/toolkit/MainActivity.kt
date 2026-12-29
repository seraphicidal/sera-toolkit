package dev.sera.toolkit

import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import dev.sera.toolkit.data.DeviceDownloadManager
import dev.sera.toolkit.ui.MainAppShell
import dev.sera.toolkit.ui.MainViewModel
import dev.sera.toolkit.ui.theme.SeraTheme
import dev.sera.toolkit.ui.theme.isSeraDarkTheme
import kotlinx.coroutines.flow.MutableStateFlow

class MainActivity : ComponentActivity() {
    private val viewModel: MainViewModel by viewModels()
    private val pendingTabRoute = MutableStateFlow<String?>(null)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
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
