package sh.invincible.bot.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.FilledIconButton
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextField
import androidx.compose.material3.TextFieldDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.isShiftPressed
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.dp

/** Why what is in a box didn't go, over it, where you are looking: as the chat's box says its own. */
@Composable
internal fun Unsent(why: String) {
    Text(why, Modifier.reading().padding(horizontal = Space.s4, vertical = Space.s1).semantics { liveRegion = androidx.compose.ui.semantics.LiveRegionMode.Polite }, style = MaterialTheme.typography.bodySmall, color = LocalBrand.current.failed)
}

/**
 * A message box docked at a page's foot (the web's composer): what leads it ([lead], "+" on Home), a field that grows to
 * six lines, and a round send; a [hint] under it where there is one ("Ada answers once this work ends"). On a keyboard,
 * Enter sends and Shift+Enter starts a new line. [send] is handed the words, trimmed, and says when it is done: they went
 * (null), and the box empties; or why they didn't, said over the box, and they are still yours to send. [edited]: the words
 * were changed.
 * [key] keeps what you wrote while you are away from the page (each conversation its own).
 */
@Composable
fun MessageDock(
    placeholder: String,
    key: String,
    enabled: Boolean = true,
    hint: String? = null,
    lead: (@Composable () -> Unit)? = null,
    before: (@Composable () -> Unit)? = null,
    after: (@Composable () -> Unit)? = null,
    /** A second way to send what's written, by its words, beside the send (shown once something is written). */
    also: Pair<String, (String, done: (why: String?) -> Unit) -> Unit>? = null,
    edited: () -> Unit = {},
    send: (String, done: (why: String?) -> Unit) -> Unit,
) {
    val brand = LocalBrand.current
    var text by rememberSaveable(key) { mutableStateOf("") }
    var sending by androidx.compose.runtime.remember(key) { mutableStateOf(false) }
    var said by androidx.compose.runtime.remember(key) { mutableStateOf<String?>(null) }
    fun deliver(how: (String, (String?) -> Unit) -> Unit) {
        val words = text.trim()
        if (words.isEmpty() || !enabled || sending) return
        sending = true
        said = null
        how(words) { why ->
            sending = false
            said = why
            if (why == null && text.trim() == words) text = ""
        }
    }
    // One big box (the owner's word, 27 November 2026): the words across all of it, and under them what leads on the left and
    // what sends on the right, the second way to send ([also]) beside Send.
    val focus = androidx.compose.runtime.remember { androidx.compose.ui.focus.FocusRequester() }
    Column(Modifier.fillMaxWidth().background(MaterialTheme.colorScheme.surface).reading().padding(horizontal = Space.s3, vertical = Space.s2)) {
        said?.let { Unsent(it) }
        Row(verticalAlignment = Alignment.Bottom, horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
            before?.invoke()
            ComposerBox(
                focus = focus,
                modifier = Modifier.weight(1f),
                field = { ComposerField(text, { if (it != text) { edited(); said = null }; text = it }, placeholder, focus, enabled = enabled, enter = { deliver(send) }) },
                leading = { lead?.invoke() },
                trailing = {
                    also?.let { (label, go) -> ComposerChoice(label, filled = false, ready = enabled && !sending && text.isNotBlank()) { deliver(go) } }
                    ComposerDisc(SendIcon, if (sending) "Sending" else "Send", ready = enabled && !sending && text.isNotBlank(), onClick = { deliver(send) })
                },
            )
            after?.invoke()
        }
        hint?.let { Text(it, style = Type.small, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(start = Space.s4, top = Space.s1)) }
    }
}
