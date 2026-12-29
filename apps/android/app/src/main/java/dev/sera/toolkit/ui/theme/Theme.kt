package dev.sera.toolkit.ui.theme

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import dev.sera.shared.SharedDarkSeraColors
import dev.sera.shared.SharedLightSeraColors
import dev.sera.shared.SharedSeraColors
import dev.sera.shared.buildSharedSeraTypography
import dev.sera.toolkit.data.ThemePreference

@Immutable
data class SeraPalette(
    val canvas: Color,
    val surface: Color,
    val sunken: Color,
    val line: Color,
    val lineStrong: Color,
    val ink: Color,
    val inkMuted: Color,
    val inkFaint: Color,
    val accent: Color,
    val accentHover: Color,
    val accentInk: Color,
    val accentWash: Color,
    val danger: Color,
    val dangerWash: Color,
    val success: Color,
    val warning: Color,
    val isDark: Boolean,
)

private fun fromShared(
    shared: SharedSeraColors,
    danger: Color,
    dangerWash: Color,
    success: Color,
    warning: Color,
    isDark: Boolean,
): SeraPalette = SeraPalette(
    canvas = shared.canvas,
    surface = shared.surface,
    sunken = shared.sunken,
    line = shared.line,
    lineStrong = shared.lineStrong,
    ink = shared.ink,
    inkMuted = shared.inkMuted,
    inkFaint = shared.inkFaint,
    accent = shared.accent,
    accentHover = shared.accentHover,
    accentInk = shared.accentInk,
    accentWash = shared.accentWash,
    danger = danger,
    dangerWash = dangerWash,
    success = success,
    warning = warning,
    isDark = isDark,
)

val LightSeraPalette = fromShared(
    shared = SharedLightSeraColors,
    danger = Color(0xFFC8372D),
    dangerWash = Color(0xFFFCECEA),
    success = Color(0xFF288A56),
    warning = Color(0xFFB87814),
    isDark = false,
)

val DarkSeraPalette = fromShared(
    shared = SharedDarkSeraColors,
    danger = Color(0xFFEC6E63),
    dangerWash = Color(0xFF331B1B),
    success = Color(0xFF4EBE82),
    warning = Color(0xFFDDA53E),
    isDark = true,
)

val LocalSeraPalette = staticCompositionLocalOf { LightSeraPalette }

private val SeraTypography = buildSharedSeraTypography(labelSmallSp = 11f, labelSmallLineSp = 14f)

@Composable
fun isSeraDarkTheme(preference: ThemePreference): Boolean {
    val systemDark = isSystemInDarkTheme()
    return when (preference) {
        ThemePreference.LIGHT -> false
        ThemePreference.DARK -> true
        ThemePreference.SYSTEM -> systemDark
    }
}

@Composable
fun SeraTheme(
    preference: ThemePreference = ThemePreference.SYSTEM,
    content: @Composable () -> Unit,
) {
    val useDark = isSeraDarkTheme(preference)
    val palette = if (useDark) DarkSeraPalette else LightSeraPalette

    val colorScheme = if (useDark) {
        darkColorScheme(
            primary = palette.accent,
            onPrimary = palette.accentInk,
            primaryContainer = palette.accentWash,
            onPrimaryContainer = palette.accent,
            background = palette.canvas,
            onBackground = palette.ink,
            surface = palette.surface,
            onSurface = palette.ink,
            surfaceVariant = palette.sunken,
            onSurfaceVariant = palette.inkMuted,
            outline = palette.line,
            outlineVariant = palette.lineStrong,
            error = palette.danger,
            errorContainer = palette.dangerWash,
        )
    } else {
        lightColorScheme(
            primary = palette.accent,
            onPrimary = palette.accentInk,
            primaryContainer = palette.accentWash,
            onPrimaryContainer = palette.accent,
            background = palette.canvas,
            onBackground = palette.ink,
            surface = palette.surface,
            onSurface = palette.ink,
            surfaceVariant = palette.sunken,
            onSurfaceVariant = palette.inkMuted,
            outline = palette.line,
            outlineVariant = palette.lineStrong,
            error = palette.danger,
            errorContainer = palette.dangerWash,
        )
    }

    CompositionLocalProvider(LocalSeraPalette provides palette) {
        MaterialTheme(
            colorScheme = colorScheme,
            typography = SeraTypography,
            content = content,
        )
    }
}
