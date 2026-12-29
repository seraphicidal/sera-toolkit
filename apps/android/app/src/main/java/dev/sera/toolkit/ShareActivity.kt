package dev.sera.toolkit

import android.content.Intent
import android.graphics.Color
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import dev.sera.toolkit.domain.ShareUrlParser
import dev.sera.toolkit.ui.ShareSheetHost
import dev.sera.toolkit.ui.ShareViewModel
import dev.sera.toolkit.ui.theme.SeraTheme
import dev.sera.toolkit.ui.theme.isSeraDarkTheme

class ShareActivity : ComponentActivity() {
    private val viewModel: ShareViewModel by viewModels()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        viewModel.handleInitialTexts(extractIntentTexts(intent))

        setContent {
            val loadedSettings by viewModel.loadedSettings.collectAsStateWithLifecycle()
            val settings by viewModel.settings.collectAsStateWithLifecycle()
            val uiState by viewModel.uiState.collectAsStateWithLifecycle()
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
                ShareSheetHost(
                    uiState = uiState,
                    settingsLoaded = loadedSettings != null,
                    notificationsPrompted = loadedSettings?.notificationsPrompted ?: true,
                    onMarkNotificationsPrompted = viewModel::markNotificationsPrompted,
                    viewModel = viewModel,
                    onFinish = { finish() },
                )
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        viewModel.handleIncomingTexts(extractIntentTexts(intent))
    }

    companion object {
        fun extractIntentTexts(intent: Intent?): List<String?> {
            if (intent == null) return emptyList()
            val primary = mutableListOf<String?>()
            intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.let { primary.add(it.toString()) }
            intent.getCharSequenceExtra(Intent.EXTRA_PROCESS_TEXT)?.let { primary.add(it.toString()) }
            if (intent.action == Intent.ACTION_SEND_MULTIPLE) {
                intent.getCharSequenceArrayListExtra(Intent.EXTRA_TEXT)?.forEach {
                    primary.add(it?.toString())
                }
                intent.getStringArrayListExtra(Intent.EXTRA_TEXT)?.forEach {
                    primary.add(it)
                }
            }
            val clip = intent.clipData
            if (clip != null) {
                for (index in 0 until clip.itemCount) {
                    val item = clip.getItemAt(index)
                    item.text?.let { primary.add(it.toString()) }
                    item.uri?.toString()?.takeIf { it.startsWith("http", ignoreCase = true) }?.let {
                        primary.add(it)
                    }
                }
            }

            if (ShareUrlParser.extractFromIntentTexts(primary).isNotEmpty()) {
                return primary
            }

            val fallback = mutableListOf<String?>()
            intent.getCharSequenceExtra(Intent.EXTRA_SUBJECT)?.let { fallback.add(it.toString()) }
            intent.dataString?.takeIf { it.isNotBlank() }?.let { fallback.add(it) }
            if (clip != null) {
                for (index in 0 until clip.itemCount) {
                    val item = clip.getItemAt(index)
                    item.htmlText?.let { fallback.add(ShareUrlParser.unescapeHtml(it)) }
                }
            }

            return if (ShareUrlParser.extractFromIntentTexts(fallback).isNotEmpty()) {
                fallback
            } else {
                primary + fallback
            }
        }
    }
}
