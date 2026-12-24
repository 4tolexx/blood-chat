package bloodchat.ui

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.LocalTextSelectionColors
import androidx.compose.foundation.text.selection.TextSelectionColors
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.LocalTextStyle
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.ExperimentalTextApi
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.Font
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontVariation
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.em
import androidx.compose.ui.unit.sp
import bloodchat.R

/**
 * Arteries are red and carry blood out; veins are drawn blue and bring it back. Sent messages are red
 * and received ones blue, everywhere in the app, and nothing else uses those two colours. The values
 * are those of web/style.css.
 */
@Immutable
class Palette(
    val dark: Boolean,
    val artery: Color,
    val vein: Color,
    val ground: Color,
    val surface: Color,
    val ink: Color,
    val quiet: Color,
    val line: Color,
    val alarm: Color,
) {
    val onVessel = Color.White
}

private val Light = Palette(
    dark = false,
    artery = Color(0xFFC8102E), vein = Color(0xFF2F3E9E), ground = Color(0xFFE9ECF5), surface = Color.White,
    ink = Color(0xFF17193A), quiet = Color(0xFF575C7D), line = Color(0xFFCCD1E3), alarm = Color(0xFFA30D25),
)
private val Dark = Palette(
    dark = true,
    artery = Color(0xFFC4203A), vein = Color(0xFF4353BD), ground = Color(0xFF12142C), surface = Color(0xFF1C1F3D),
    ink = Color(0xFFECEEFA), quiet = Color(0xFFA4A9CB), line = Color(0xFF353A63), alarm = Color(0xFFFF8C9B),
)

@OptIn(ExperimentalTextApi::class)
private fun cabin(weight: FontWeight) = Font(R.font.cabin, weight, variationSettings = FontVariation.Settings(FontVariation.weight(weight.weight)))

/** The app's own words. It is modelled on Gill Sans, which the page asks for. */
private val Cabin = FontFamily(cabin(FontWeight.Normal), cabin(FontWeight.SemiBold), cabin(FontWeight.Bold))

/** Two voices: the app speaks in Cabin, and what people write is in the phone's own font, which has every letter. */
@Immutable
class Type {
    val name = TextStyle(fontFamily = Cabin, fontWeight = FontWeight.Bold, fontSize = 48.sp, lineHeight = 50.sp, letterSpacing = (-0.03).em)
    val motto = TextStyle(fontFamily = Cabin, fontSize = 20.sp, lineHeight = 26.sp)
    val title = TextStyle(fontFamily = Cabin, fontWeight = FontWeight.Bold, fontSize = 28.sp, lineHeight = 34.sp, letterSpacing = (-0.01).em)
    val head = TextStyle(fontFamily = Cabin, fontWeight = FontWeight.SemiBold, fontSize = 18.sp, lineHeight = 24.sp)
    val body = TextStyle(fontFamily = Cabin, fontSize = 17.sp, lineHeight = 24.sp)
    val strong = TextStyle(fontFamily = Cabin, fontWeight = FontWeight.SemiBold, fontSize = 17.sp, lineHeight = 24.sp)
    val small = TextStyle(fontFamily = Cabin, fontSize = 14.sp, lineHeight = 19.sp)
    val written = TextStyle(fontFamily = FontFamily.Default, fontSize = 16.sp, lineHeight = 22.sp)
    val key = TextStyle(fontFamily = FontFamily.Monospace, fontWeight = FontWeight.SemiBold, fontSize = 22.sp, lineHeight = 30.sp)
}

val LocalPalette = staticCompositionLocalOf { Light }
val LocalType = staticCompositionLocalOf { Type() }

/** Things that are pressed or filled in are nearly square; only vessels are round. */
val Corner = RoundedCornerShape(8.dp)
/** The space between the content and the edge of the screen. */
val Edge = 24.dp

@Composable
fun BloodTheme(dark: Boolean = isSystemInDarkTheme(), content: @Composable () -> Unit) {
    val p = if (dark) Dark else Light
    val scheme = (if (dark) darkColorScheme() else lightColorScheme()).copy(
        primary = p.ink, onPrimary = p.ground, background = p.ground, onBackground = p.ink, surface = p.surface, onSurface = p.ink,
        surfaceVariant = p.surface, onSurfaceVariant = p.quiet, surfaceContainerHigh = p.surface, outline = p.quiet, outlineVariant = p.line,
        error = p.alarm, secondary = p.ink, onSecondary = p.ground, tertiary = p.ink, onTertiary = p.ground,
    )
    val type = Type()
    MaterialTheme(colorScheme = scheme) {
        CompositionLocalProvider(
            LocalPalette provides p,
            LocalType provides type,
            LocalContentColor provides p.ink,
            LocalTextStyle provides type.body,
            LocalTextSelectionColors provides TextSelectionColors(handleColor = p.ink, backgroundColor = p.quiet.copy(alpha = .35f)),
            content = content,
        )
    }
}
