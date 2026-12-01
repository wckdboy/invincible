@file:OptIn(androidx.compose.material3.ExperimentalMaterial3Api::class)

package sh.invincible.bot.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch
import sh.invincible.bot.app.AppModel
import sh.invincible.bot.core.AppAsk
import sh.invincible.bot.core.Json
import sh.invincible.bot.core.NodeError
import sh.invincible.bot.core.Once
import sh.invincible.bot.core.Roster
import sh.invincible.bot.core.TaskWords
import sh.invincible.bot.core.TeamTask
import sh.invincible.bot.core.ThisDevice
import sh.invincible.bot.core.get
import sh.invincible.bot.core.string

/*
 * A connected app's asks as they are drawn (core/AppAsk.kt has their words; the web's lib/app-asks.ts and views/team-forms.ts):
 * the app first and marked, its label never cut, beside nobody's face, and the whole of what it asks on screen before a yes to
 * it can be given.
 */

/** A connected app's place beside its words: a plug, never a face, as no agent of yours speaks. */
@Composable
internal fun AppFace(size: Dp) {
    Box(Modifier.size(size).clip(CircleShape).background(LocalBrand.current.ink.copy(alpha = 0.06f)), contentAlignment = Alignment.Center) {
        Icon(PlugIcon, null, Modifier.size(size / 2), tint = LocalBrand.current.quiet)
    }
}

/** A row's line, [maxLines] at most. Where it is a connected app's ask ([app]: its label, which begins it) the label comes
 * first and whole, however many lines it takes, and what it asks under it, cut as any row's. */
@Composable
internal fun RowLine(line: String, app: String?, style: TextStyle, color: Color, maxLines: Int) {
    if (app == null || !line.startsWith(app)) return Text(line, style = style, color = color, maxLines = maxLines, overflow = TextOverflow.Ellipsis)
    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Text(app, style = style, color = color)
        line.removePrefix(app).trim().takeIf { it.isNotEmpty() }?.let { Text(it, style = style, color = color, maxLines = maxLines, overflow = TextOverflow.Ellipsis) }
    }
}

/** What comes first of an app's ask: which app, whole, and that it is no agent of yours that asks. */
@Composable
internal fun AppSays(line: String, note: String) {
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(Space.s3)) {
        AppFace(28.dp)
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(line, style = Type.title, modifier = Modifier.semantics { heading() })
            Text(note, style = Type.meta, color = LocalBrand.current.needs)
        }
    }
}

/**
 * The whole of what a connected app asks, and its answers under all of it: whom it asks, what it is called, its goal, what is to
 * pass and what it may spend, none of it cut. Its brief not kept here, it has no yes: there is nothing to say yes to.
 */
@Composable
internal fun WholeAsk(whole: AppAsk.Whole, said: String?, sending: Boolean, no: () -> Unit, yes: () -> Unit) {
    val quiet = MaterialTheme.colorScheme.onSurfaceVariant
    Column(Modifier.fillMaxWidth().padding(horizontal = Space.margin, vertical = Space.s2), verticalArrangement = Arrangement.spacedBy(Space.s3)) {
        AppSays(whole.ask.line, whole.note)
        Text(whole.title, style = Type.title)
        Text(whole.goal ?: "Its brief isn't kept on this ${ThisDevice.kind}: it's read from your node first.", style = Type.body, color = if (whole.goal != null) MaterialTheme.colorScheme.onSurface else quiet)
        if (whole.gates.isNotEmpty()) {
            Text("Done when these pass:", style = Type.body)
            for (gate in whole.gates) Text(gate, style = Type.mono)
        }
        whole.budget?.let { Text(it, style = Type.body) }
        said?.let { Text(it, style = Type.meta, color = LocalBrand.current.danger) }
        if (whole.goal != null) Decision(no = whole.no, yes = whole.yes, onNo = no, onYes = yes, enabled = !sending)
        else OutlinedButton(onClick = no, enabled = !sending) { Text(whole.no) }
    }
}

/**
 * An app's ask for a task, whole, over the page: what every yes to it opens first ([yes]: "approve", "resume", or "again", which
 * gives it again). It is the task as the team has it now; where it is answered elsewhere meanwhile, it goes. [given]: the work
 * given again, by its new id.
 */
@Composable
internal fun AppAskSheet(app: AppModel, task: TeamTask, yes: String, close: () -> Unit, given: (String) -> Unit = {}) {
    val table by app.table.collectAsState()
    val scope = rememberCoroutineScope()
    var said by remember(task.id) { mutableStateOf<String?>(null) }
    var sending by remember(task.id) { mutableStateOf(false) }
    val now = AppAsk.whole(task, yes, Roster.namesIn(table.snapshot))
    // (As it was when its answer was sent, until that is answered: the very yes makes it one that is asked no longer, and it is
    // what is waited on that closes it.)
    val whole = remember(if (sending) true else now) { now }
    val giving = Once.at("again ${task.id}")
    val asked = remember(task.id) { task.status }
    val over = !sending && (whole == null || task.status != asked)
    LaunchedEffect(over) { if (over) close() }
    if (whole == null) return
    // (Sent whether or not the sheet is closed meanwhile.)
    fun answer(action: String) {
        sending = true
        app.launch {
            said = app.answerTask(task, action)
            sending = false
            if (said == null) close()
        }
    }
    fun again() {
        sending = true
        scope.launch {
            try {
                val made = app.client?.once(giving, "/api/team/tasks", TaskWords.giveAgain(task) as Json.Obj)
                app.refresh()
                made?.get("task")?.get("id")?.string?.let(given) ?: close()
            } catch (e: NodeError) {
                said = e.message
            } finally {
                sending = false
            }
        }
    }
    ModalBottomSheet(onDismissRequest = close, sheetState = rememberFullSheet(), containerColor = MaterialTheme.colorScheme.surface) {
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).navigationBarsPadding().padding(bottom = Space.s4)) {
            WholeAsk(whole, said, sending, no = { if (yes == "approve") answer("stop") else close() }, yes = { if (yes == "again") again() else answer(yes) })
        }
    }
}
