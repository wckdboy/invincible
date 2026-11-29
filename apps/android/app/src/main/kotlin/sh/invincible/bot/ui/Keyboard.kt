package sh.invincible.bot.ui

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.height
import androidx.compose.material3.AlertDialogDefaults
import androidx.compose.material3.BasicAlertDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ProvideTextStyle
import androidx.compose.material3.Surface
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Alignment
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.composed
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.DialogProperties

/*
 * A form's action stays on the screen above the keyboard (the lead's word of 29 November 2026, after the iPhone's Join sat
 * under its keyboard; held by scripts/perf.ts's keyboard part, a small phone with large type). A dialog's window is panned by
 * default, just far enough to show the focused field, so a tall dialog's buttons stayed under the keyboard; edge to edge and
 * kept clear of the keyboard instead, Material's AlertDialog gives its scrolling text the room that is left and keeps its
 * buttons in view. On a page, which the keyboard shortens (Root's safe drawing insets hold it), a focused field is brought
 * into view alone: its action under it stayed below the fold until scrolled to.
 */

/** A dialog with a text field: its window the whole screen, edge to edge, so what it holds can keep clear of the keyboard
 * (with [clearOfKeyboard]). A window fitted to the system's is moved, not resized: Android pans it just far enough to show
 * the focused field, and a tall dialog's buttons stayed under the keyboard. */
internal val KeyboardDialog = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false)

/** A [KeyboardDialog]'s box kept clear of the system's bars and of the keyboard, at the platform dialog's margins from the
 * screen's edges: Material's AlertDialog gives its scrolling text the room that is left and keeps its buttons in view. */
internal fun Modifier.clearOfKeyboard(): Modifier = safeDrawingPadding().padding(horizontal = Space.s5, vertical = Space.s3)

/**
 * A dialog with a text field: Material's AlertDialog as it draws one (its slots, shape, colours and type), a
 * [KeyboardDialog] kept clear of the keyboard, its text scrolling between its title and its buttons. Where its room is
 * short (under [SHORT] tall: the keyboard up on a small phone with large type), its spacing tightens and its title is a size
 * smaller, so a field with its label still fits whole: AlertDialog's own spacing (24 dp round it, 16 under its title, 24
 * over its buttons) left 360 × 640 dp at 1.5 type about 55 dp for its text, and a field with its label needs about 80.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun FormDialog(
    onDismissRequest: () -> Unit,
    title: @Composable () -> Unit,
    text: @Composable () -> Unit,
    confirmButton: @Composable () -> Unit,
    dismissButton: (@Composable () -> Unit)? = null,
) {
    BasicAlertDialog(onDismissRequest = onDismissRequest, modifier = Modifier.clearOfKeyboard(), properties = KeyboardDialog) {
        BoxWithConstraints {
            val short = maxHeight < SHORT
            Surface(shape = AlertDialogDefaults.shape, color = AlertDialogDefaults.containerColor, tonalElevation = AlertDialogDefaults.TonalElevation) {
                Column(Modifier.padding(if (short) 16.dp else 24.dp)) {
                    CompositionLocalProvider(LocalContentColor provides AlertDialogDefaults.titleContentColor) {
                        ProvideTextStyle(if (short) MaterialTheme.typography.titleLarge else MaterialTheme.typography.headlineSmall, title)
                    }
                    Spacer(Modifier.height(if (short) 8.dp else 16.dp))
                    Box(Modifier.weight(1f, fill = false)) {
                        CompositionLocalProvider(LocalContentColor provides AlertDialogDefaults.textContentColor) {
                            ProvideTextStyle(MaterialTheme.typography.bodyMedium, text)
                        }
                    }
                    Spacer(Modifier.height(if (short) 8.dp else 24.dp))
                    Row(Modifier.align(Alignment.End), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        dismissButton?.invoke()
                        confirmButton()
                    }
                }
            }
        }
    }
}

/** Under this, a [FormDialog]'s room is short. */
private val SHORT = 420.dp

/** A field and its action, brought into view together whenever the keyboard's height changes while something in it has
 * focus: the field alone is what a page brings into view by itself, and only as it takes focus, before the keyboard has
 * shortened what holds it (a [KeyboardDialog]'s text, the field on its own). What is brought into view reaches past its
 * box: above it by an outlined field's label, which sits half over its top border (half its 16 sp line), and 12 dp of air;
 * below it by 8 dp. Its box alone stopped the scroll with the label cut through at the edge (the lead's word, 29 November
 * 2026). */
@OptIn(ExperimentalFoundationApi::class)
internal fun Modifier.keptInViewWithKeyboard(): Modifier = composed {
    val requester = remember { BringIntoViewRequester() }
    var focused by remember { mutableStateOf(false) }
    var size by remember { mutableStateOf(IntSize.Zero) }
    val density = LocalDensity.current
    val keyboard = WindowInsets.ime.getBottom(density)
    val above = with(density) { LABEL_OVERHANG.toPx() + AIR_ABOVE.toPx() }
    val below = with(density) { AIR_BELOW.toPx() }
    val label = with(density) { LABEL_OVERHANG.toPx() }
    val firstLine = with(density) { FIELD_LINE.toPx() + 32.dp.toPx() }
    LaunchedEffect(focused, keyboard, size) {
        if (!focused || keyboard <= 0) return@LaunchedEffect
        requester.bringIntoView(Rect(0f, -above, size.width.toFloat(), size.height + below))
        // (Then its label and its first line, with no air: where the whole is taller than the room, the scroll keeps
        // whichever edge is nearer, and a field's supporting words under it left its label cut at the top. Where they are
        // in view already, nothing moves.)
        requester.bringIntoView(Rect(0f, -label, size.width.toFloat(), minOf(size.height.toFloat(), firstLine)))
    }
    bringIntoViewRequester(requester).onSizeChanged { size = it }.onFocusChanged { focused = it.hasFocus }
}

/** A [KeyboardDialog]'s scrolling text, with room at its top for an outlined field's label, which sits half over the
 * field's top border, outside its box: where the field is the text's first part, the scroll's edge cut it through. */
internal fun Modifier.roomForLabels(): Modifier = composed { padding(top = with(LocalDensity.current) { LABEL_OVERHANG.toDp() }) }

/**
 * How many lines a field asking for [lines] may take where [room] is all its dialog's text has (the keyboard up on a small
 * phone with large type): [lines] where they fit whole with its label and air round it, else one, so the field's label and
 * border show whole and it grows as it is written in (360 × 640 dp at 1.5 type left Give a task about 95 dp for a field of
 * three lines that needs about 140).
 */
@Composable
internal fun linesThatFit(lines: Int, room: Dp): Int {
    val density = LocalDensity.current
    // (An outlined field: its lines of bodyLarge's 24 sp, 16 dp above and below them; its label's overhang, and the air.)
    fun whole(n: Int) = with(density) { (FIELD_LINE * n).toDp() + 32.dp + LABEL_OVERHANG.toDp() + AIR_ABOVE + AIR_BELOW }
    return if (room >= whole(lines)) lines else 1
}

private val FIELD_LINE = 24.sp

/** How far an outlined field's label reaches above its box: half its line (bodySmall's 16 sp), in the phone's type size. */
private val LABEL_OVERHANG = 8.sp
private val AIR_ABOVE = 12.dp
private val AIR_BELOW = 8.dp
