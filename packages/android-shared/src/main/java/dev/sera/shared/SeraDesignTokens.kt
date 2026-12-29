package dev.sera.shared

import androidx.compose.material3.Typography
import androidx.compose.runtime.Immutable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.sp

@Immutable
data class SharedSeraColors(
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
)

val SharedLightSeraColors = SharedSeraColors(
    canvas = Color(0xFFFBFBF9),
    surface = Color(0xFFFFFFFF),
    sunken = Color(0xFFF4F4F1),
    line = Color(0xFFE0E0DC),
    lineStrong = Color(0xFFC7C7C1),
    ink = Color(0xFF18181D),
    inkMuted = Color(0xFF52525C),
    inkFaint = Color(0xFF5D5D67),
    accent = Color(0xFF3B5BD4),
    accentHover = Color(0xFF2E4BC0),
    accentInk = Color(0xFFFFFFFF),
    accentWash = Color(0xFFEDF0FC),
)

val SharedDarkSeraColors = SharedSeraColors(
    canvas = Color(0xFF0F0F12),
    surface = Color(0xFF17171B),
    sunken = Color(0xFF202026),
    line = Color(0xFF2E2E36),
    lineStrong = Color(0xFF484853),
    ink = Color(0xFFF2F2F5),
    inkMuted = Color(0xFFB5B5BF),
    inkFaint = Color(0xFF9A9AA6),
    accent = Color(0xFF7F98F5),
    accentHover = Color(0xFF98ADFA),
    accentInk = Color(0xFF0D1126),
    accentWash = Color(0xFF1E2542),
)

fun buildSharedSeraTypography(labelSmallSp: Float = 11f, labelSmallLineSp: Float = 14f): Typography {
    return Typography(
        titleLarge = TextStyle(
            fontFamily = FontFamily.SansSerif,
            fontWeight = FontWeight.SemiBold,
            fontSize = 20.sp,
            lineHeight = 26.sp,
        ),
        titleMedium = TextStyle(
            fontFamily = FontFamily.SansSerif,
            fontWeight = FontWeight.Medium,
            fontSize = 16.sp,
            lineHeight = 22.sp,
        ),
        bodyLarge = TextStyle(
            fontFamily = FontFamily.SansSerif,
            fontWeight = FontWeight.Normal,
            fontSize = 15.sp,
            lineHeight = 22.sp,
        ),
        bodyMedium = TextStyle(
            fontFamily = FontFamily.SansSerif,
            fontWeight = FontWeight.Normal,
            fontSize = 13.5.sp,
            lineHeight = 19.sp,
        ),
        labelMedium = TextStyle(
            fontFamily = FontFamily.SansSerif,
            fontWeight = FontWeight.Medium,
            fontSize = 12.sp,
            lineHeight = 16.sp,
            letterSpacing = 0.4.sp,
        ),
        labelSmall = TextStyle(
            fontFamily = FontFamily.SansSerif,
            fontWeight = FontWeight.Medium,
            fontSize = labelSmallSp.sp,
            lineHeight = labelSmallLineSp.sp,
        ),
    )
}
