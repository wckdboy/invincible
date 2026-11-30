package sh.invincible.bot.ui

import android.app.Activity
import android.content.Context
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.wrapContentWidth
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.core.view.WindowCompat
import androidx.compose.material3.ExperimentalMaterial3ExpressiveApi
import androidx.compose.material3.MaterialExpressiveTheme
import androidx.compose.material3.Shapes
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.material3.Typography
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import sh.invincible.bot.core.AgentState

/*
 * The look on Android: Android's own components, as the Apple app is Apple's. Material 3 Expressive (the owner's word, 21
 * Nov): its motion (springs that answer a tap or a page opening), its emphasized type and its shapes. Monochrome (the
 * owner's word, 26 November 2026: black, white and greys, bold type; colour kept for the agents, so they are told apart at
 * a glance; red only for what went wrong; gold, amber and cream gone; the primary shown by the I-beam in one ink), as
 * Brand.swift and the web's tokens have it, never the wallpaper's: the ink (black on light, white on dark), what is written
 * on it, true greys, and the red. What is going on among the agents is said in ink and weight, never a colour of its own:
 * at work and what needs you in the ink (the word beside says which), what ended in grey, only a failure in red. The words
 * always say it; the colour never alone. Nothing moves at rest.
 */

@Immutable
data class Brand(
    val ink: Color,
    val onInk: Color,
    val paper: Color,
    val raised: Color,
    /** One step past [raised], as the web's --surface-3 (hover, active): a card already raised, chosen. */
    val active: Color,
    val line: Color,
    val quiet: Color,
    val danger: Color,
    val working: Color,
    val needs: Color,
    val failed: Color,
    val done: Color,
) {
    fun of(tone: AgentState.Tone): Color? = when (tone) {
        AgentState.Tone.WORK -> working
        AgentState.Tone.NEEDS -> needs
        AgentState.Tone.FAILED -> failed
        AgentState.Tone.OK -> done
        AgentState.Tone.NEUTRAL -> null
    }
}

// (The ink and the red are scripts/brand.ts' INK, as the Apple app's asset catalog has them; the greys the web's.)
internal val LightInk = Color(0xFF0A0A0B)
private val LightQuiet = Color(0xFF52525A)
private val LightDanger = Color(0xFFC4141B)
internal val Light = Brand(
    ink = LightInk, onInk = Color(0xFFFFFFFF), paper = Color(0xFFFFFFFF), raised = Color(0xFFF4F4F5), active = Color(0xFFEBEBED), line = Color(0x1F0A0A0B),
    quiet = LightQuiet, danger = LightDanger, working = LightInk, needs = LightInk, failed = LightDanger, done = LightQuiet,
)

internal val DarkInk = Color(0xFFFFFFFF)
private val DarkQuiet = Color(0xFFA1A1A9)
private val DarkDanger = Color(0xFFEE2C36)
internal val Dark = Brand(
    ink = DarkInk, onInk = Color(0xFF0A0A0B), paper = Color(0xFF0A0A0B), raised = Color(0xFF17171A), active = Color(0xFF1F1F23), line = Color(0x24FFFFFF),
    quiet = DarkQuiet, danger = DarkDanger, working = DarkInk, needs = DarkInk, failed = DarkDanger, done = DarkQuiet,
)

val LocalBrand = staticCompositionLocalOf { Light }

/** The spacing scale (the PWA's --sp-*, Brand.swift's Space), in dp. */
object Space {
    val s1 = 4.dp
    val s2 = 8.dp
    val s3 = 12.dp
    val s4 = 16.dp
    val s5 = 20.dp
    val s6 = 24.dp
    val s8 = 32.dp
    val s10 = 40.dp
    val margin = 16.dp
    val touch = 48.dp
    /** A wide screen's sidebar (T3 Code's, about 268 wide on the web), and the details card beside a task's thread. */
    val sidebar = 280.dp
    val details = 320.dp
    /** Wide enough for the sidebar beside a pane; and for a task's details card beside its thread too. */
    val wide = 600.dp
    val roomy = 1100.dp
    /** As wide as words are read well (the web's thread and its narrow pages). */
    val reading = 760.dp
}

/** How wide the list is beside a page: wider for larger text, which left a name in it four letters, but two fifths of the window
 * at most, so a page has its room. */
internal fun sidebarWidth(window: Dp, fontScale: Float): Dp = maxOf(Space.sidebar, minOf(Space.sidebar * fontScale.coerceIn(1f, 1.4f), window * 0.4f))

/** No wider than words are read well, in the middle of what is wider (a tablet's pane): as wide as a phone. Of a list, each of
 * its items, so it scrolls from anywhere in the pane. */
internal fun Modifier.reading(most: Dp = Space.reading): Modifier = fillMaxWidth().wrapContentWidth(Alignment.CenterHorizontally).widthIn(max = most).fillMaxWidth()

/**
 * The type scale beyond Material's own (DESIGN.md's "Type": a phone's body 15, its meta 13; tighter tracking on titles).
 * Every figure in the sans is tabular, as DESIGN.md asks of every number that changes or lines up (counts, relative
 * times, durations, money), so the sans is everything said in words and every figure that isn't a machine value. Mono
 * is for machine values only (ids, branches, SHAs, artifacts, file paths, model refs, commands and code, node names,
 * repositories, a machine's own status line, exact clock times in a log), at 12, and 11 inside a sentence: never a
 * count, a time, money or a word. Sizes in sp, so they follow the font scale.
 */
object Type {
    private val tnum = TNUM
    val display = TextStyle(fontSize = 26.sp, lineHeight = 30.sp, fontWeight = FontWeight.SemiBold, letterSpacing = (-0.6).sp, fontFeatureSettings = tnum)
    val title = TextStyle(fontSize = 17.sp, lineHeight = 22.sp, fontWeight = FontWeight.SemiBold, letterSpacing = (-0.25).sp, fontFeatureSettings = tnum)
    val section = TextStyle(fontSize = 13.sp, lineHeight = 18.sp, fontWeight = FontWeight.SemiBold, letterSpacing = 0.sp, fontFeatureSettings = tnum)
    val body = TextStyle(fontSize = 15.sp, lineHeight = 21.sp, letterSpacing = 0.sp, fontFeatureSettings = tnum)
    val rowTitle = TextStyle(fontSize = 15.sp, lineHeight = 20.sp, fontWeight = FontWeight.Medium, letterSpacing = (-0.1).sp, fontFeatureSettings = tnum)
    val meta = TextStyle(fontSize = 13.sp, lineHeight = 17.sp, letterSpacing = 0.sp, fontFeatureSettings = tnum)
    val small = TextStyle(fontSize = 12.sp, lineHeight = 16.sp, letterSpacing = 0.1.sp, fontFeatureSettings = tnum)
    val word = TextStyle(fontSize = 13.sp, lineHeight = 17.sp, fontWeight = FontWeight.SemiBold, letterSpacing = 0.sp, fontFeatureSettings = tnum)
    /** A section's quiet head, in capitals (DESIGN.md: 11 sp semibold sans, tracked 0.06 em). Used only where DESIGN.md names it. */
    val eyebrow = TextStyle(fontSize = 11.sp, lineHeight = 14.sp, fontWeight = FontWeight.SemiBold, letterSpacing = 0.66.sp, fontFeatureSettings = tnum)
    /** A machine value on its own line or in a meta line. */
    val mono = TextStyle(fontSize = 12.sp, lineHeight = 16.sp, fontFamily = FontFamily.Monospace, letterSpacing = 0.sp)
    /** A machine value inside a sentence (an approval's code, a key's address). */
    val monoInline = SpanStyle(fontSize = 11.sp, fontFamily = FontFamily.Monospace, letterSpacing = 0.sp)
    val badge = TextStyle(fontSize = 10.sp, lineHeight = 12.sp, fontWeight = FontWeight.Bold, letterSpacing = 0.sp, fontFeatureSettings = tnum)
}

/** Tabular figures (OpenType tnum): every figure the same width, so a number that changes doesn't jitter. */
private const val TNUM = "tnum"

/** Material's type, its titles and headings tracked tighter (the primary's titles are set close, as the web's Geist is), its
 * text and labels with no space put between their letters (as Type.body: Material spaces them out by up to 0.5 sp), and
 * every figure in it tabular, as the app's own (Type). */
@OptIn(ExperimentalMaterial3ExpressiveApi::class)
internal fun invincibleTypography(): Typography {
    val t = Typography()
    fun TextStyle.tight(by: Double) = copy(letterSpacing = (fontSize.value * by).sp, fontFeatureSettings = TNUM)
    fun TextStyle.tnum() = copy(fontFeatureSettings = TNUM)
    fun TextStyle.said() = copy(letterSpacing = Type.body.letterSpacing, fontFeatureSettings = TNUM)
    return t.copy(
        displayLarge = t.displayLarge.tight(-0.025), displayMedium = t.displayMedium.tight(-0.025), displaySmall = t.displaySmall.tight(-0.02),
        headlineLarge = t.headlineLarge.tight(-0.02), headlineMedium = t.headlineMedium.tight(-0.02), headlineSmall = t.headlineSmall.tight(-0.015),
        titleLarge = t.titleLarge.tight(-0.012), titleMedium = t.titleMedium.tight(-0.006), titleSmall = t.titleSmall.tight(0.0),
        bodyLarge = t.bodyLarge.said(), bodyMedium = t.bodyMedium.said(), bodySmall = t.bodySmall.said(),
        labelLarge = t.labelLarge.said(), labelMedium = t.labelMedium.said(), labelSmall = t.labelSmall.said(),
        displayLargeEmphasized = t.displayLargeEmphasized.tnum(), displayMediumEmphasized = t.displayMediumEmphasized.tnum(), displaySmallEmphasized = t.displaySmallEmphasized.tnum(),
        headlineLargeEmphasized = t.headlineLargeEmphasized.tnum(), headlineMediumEmphasized = t.headlineMediumEmphasized.tnum(), headlineSmallEmphasized = t.headlineSmallEmphasized.tnum(),
        titleLargeEmphasized = t.titleLargeEmphasized.tnum(), titleMediumEmphasized = t.titleMediumEmphasized.tnum(), titleSmallEmphasized = t.titleSmallEmphasized.tnum(),
        bodyLargeEmphasized = t.bodyLargeEmphasized.said(), bodyMediumEmphasized = t.bodyMediumEmphasized.said(), bodySmallEmphasized = t.bodySmallEmphasized.said(),
        labelLargeEmphasized = t.labelLargeEmphasized.said(), labelMediumEmphasized = t.labelMediumEmphasized.said(), labelSmallEmphasized = t.labelSmallEmphasized.said(),
    )
}

/** How this phone shows the app (Settings' Appearance): as the phone does ("system"), always "light", or always "dark".
 * Read once, then the one value the theme reads, so a change shows at once. */
internal object AppearanceSetting {
    private const val KEY = "appearance"
    private var state: MutableState<String>? = null

    fun theme(context: Context): MutableState<String> = state ?: mutableStateOf(prefs(context).getString(KEY, "system") ?: "system").also { state = it }

    fun set(context: Context, theme: String) {
        prefs(context).edit().putString(KEY, theme).apply()
        theme(context).value = theme
    }

    private fun prefs(context: Context) = (context.applicationContext ?: context).getSharedPreferences("invincible", Context.MODE_PRIVATE)
}

@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
fun InvincibleTheme(content: @Composable () -> Unit) {
    val choice by AppearanceSetting.theme(LocalContext.current)
    val dark = when (choice) {
        "light" -> false
        "dark" -> true
        else -> isSystemInDarkTheme()
    }
    // (The system bars' icons follow the page, light or dark, whatever the phone's own mode.)
    val view = LocalView.current
    if (!view.isInEditMode) {
        SideEffect {
            val window = (view.context as? Activity)?.window ?: return@SideEffect
            WindowCompat.getInsetsController(window, view).apply {
                isAppearanceLightStatusBars = !dark
                isAppearanceLightNavigationBars = !dark
            }
        }
    }
    val b = if (dark) Dark else Light
    val scheme = if (dark) {
        darkColorScheme(
            primary = b.ink, onPrimary = b.onInk, secondary = b.ink, onSecondary = b.onInk, background = b.paper, onBackground = b.ink,
            surface = b.paper, onSurface = b.ink, surfaceVariant = b.raised, onSurfaceVariant = b.quiet, surfaceContainer = b.raised,
            surfaceContainerHigh = b.raised, surfaceContainerLow = b.paper, outline = b.line, outlineVariant = b.line, error = b.failed,
            secondaryContainer = b.raised, onSecondaryContainer = b.ink,
        )
    } else {
        lightColorScheme(
            primary = b.ink, onPrimary = b.onInk, secondary = b.ink, onSecondary = b.onInk, background = b.paper, onBackground = b.ink,
            surface = b.paper, onSurface = b.ink, surfaceVariant = b.raised, onSurfaceVariant = b.quiet, surfaceContainer = b.raised,
            surfaceContainerHigh = b.raised, surfaceContainerLow = b.paper, outline = b.line, outlineVariant = b.line, error = b.failed,
            secondaryContainer = b.raised, onSecondaryContainer = b.ink,
        )
    }
    val shapes = Shapes(small = RoundedCornerShape(12.dp), medium = RoundedCornerShape(16.dp), large = RoundedCornerShape(20.dp))
    CompositionLocalProvider(LocalBrand provides b) {
        MaterialExpressiveTheme(colorScheme = scheme, shapes = shapes, typography = invincibleTypography(), content = content)
    }
}
