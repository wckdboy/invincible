package sh.invincible.bot.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import java.util.Locale
import kotlinx.coroutines.launch
import sh.invincible.bot.core.Agent
import sh.invincible.bot.core.Given
import sh.invincible.bot.core.TeamTask

/*
 * The tasks your agent gave the agents from a chat, as one compact card under the answer that gave them (DESIGN.md
 * "The tasks it gave, as one card", core/Given.kt): an eyebrow head with the count and standing, a row for each task
 * (GivenRow), as tall while the team doesn't hold it yet so nothing shifts, with a ⋯ that stops one in hand (the chat
 * says a task once: UnderwayWords.strip), and the run timeline folded at its foot (RunTimelineView). Still.
 */

@Composable
internal fun GivenCard(
    ids: List<String>,
    tasks: List<TeamTask>,
    agents: List<Agent>,
    removed: List<Pair<String, String>>,
    openTask: (String) -> Unit,
    /** Stops a task, answering why it couldn't (null: it did); null where this device may not. */
    stop: (suspend (String) -> String?)? = null,
    footer: (@Composable () -> Unit)? = null,
) {
    if (ids.isEmpty()) return
    val brand = LocalBrand.current
    val scope = rememberCoroutineScope()
    var stopping by remember { mutableStateOf<String?>(null) }
    var problem by remember { mutableStateOf<String?>(null) }
    val known = remember(ids, tasks, agents, removed) { Given.rows(ids, tasks, agents, removed).associateBy { it.id } }
    val slots = remember(ids, known) { ids.map { id -> id to known[id] } }
    val head = remember(slots) { Given.head(slots.map { it.second?.tone ?: Given.Tone.WAITING }) }

    Column(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = Space.margin, vertical = Space.s1)
            .clip(MaterialTheme.shapes.large)
            .background(brand.raised),
    ) {
        Text(
            head.uppercase(Locale.ROOT),
            style = Type.eyebrow,
            color = brand.quiet,
            modifier = Modifier.padding(start = 14.dp, end = 14.dp, top = 10.dp, bottom = 4.dp),
        )
        slots.forEachIndexed { index, (id, row) ->
            if (index > 0) HorizontalDivider(color = brand.line, thickness = 0.5.dp)
            val stops = row != null && stop != null && Given.stops(tasks.firstOrNull { it.id == id }, may = true)
            GivenRow(
                row,
                open = { openTask(id) },
                stop = if (stops) ({
                    stopping = id
                    scope.launch {
                        problem = stop!!(id)
                        stopping = null
                    }
                }) else null,
                stopping = stopping == id,
            )
        }
        problem?.let { Text(it, style = Type.meta, color = brand.danger, modifier = Modifier.padding(horizontal = 14.dp, vertical = Space.s1)) }
        // (The run as one picture, folded: drawn once opened. Its fold is there from the first frame, so nothing moves.)
        HorizontalDivider(color = brand.line, thickness = 0.5.dp)
        RunTimelineFold(ids, tasks, agents)
        if (footer != null) {
            HorizontalDivider(color = brand.line, thickness = 0.5.dp)
            footer()
        }
    }
}

/**
 * A task it gave as the card's row: its agent's still face, its name with where its work went and how long it took, or how it
 * stands, at the end of the name's line, and under them what it did, its verdict first (red where it didn't pass); or a task
 * the team doesn't hold yet (null), in waiting. One layout for both, each line a line of text whether or not it has words yet,
 * so a row in waiting is as tall as the row it becomes at every text size. At the largest (1.5 and up) its parts are a line
 * each, and what it did has two. A row opens its thread; its ⋯, while its task is in hand, stops it ([stop]).
 */
@Composable
private fun GivenRow(row: Given.Row?, open: () -> Unit, stop: (() -> Unit)? = null, stopping: Boolean = false) {
    val brand = LocalBrand.current
    val stacked = LocalDensity.current.fontScale >= STACKED
    val end = listOfNotNull(row?.shipped, row?.end?.takeIf { it.isNotEmpty() }).joinToString(" · ")
    val words = buildAnnotatedString {
        if (row?.verdict != null) withStyle(SpanStyle(color = if (row.tone == Given.Tone.FAILED) brand.danger else brand.quiet, fontWeight = FontWeight.Medium)) { append("${row.verdict} · ") }
        append(row?.line ?: " ")
    }
    @Composable
    fun name(modifier: Modifier = Modifier) = Text(row?.name ?: " ", modifier, style = Type.rowTitle.copy(fontWeight = FontWeight.SemiBold), color = brand.ink, maxLines = 1, overflow = TextOverflow.Ellipsis)
    @Composable
    fun ends(modifier: Modifier = Modifier) = Text(end.ifEmpty { " " }, modifier, style = Type.small, color = if (row?.tone == Given.Tone.WORK) brand.ink else brand.quiet, maxLines = 1, overflow = TextOverflow.Ellipsis)
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        Row(
            Modifier
                .weight(1f)
                .clickable(onClickLabel = row?.let { "Open ${it.name}'s task" }, onClick = open)
                .semantics(mergeDescendants = true) {
                    role = Role.Button
                    if (row == null) contentDescription = "A task it gave, being read"
                }
                .heightIn(min = 56.dp)
                .padding(start = 14.dp, end = if (stop != null) 0.dp else 14.dp, top = 8.dp, bottom = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(Space.s3),
        ) {
            if (row != null) AgentMarkView(row.assignee, row.avatar, 24.dp, description = null, dot = false)
            else Box(Modifier.size(24.dp).clip(CircleShape).background(brand.active))
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                if (stacked) name() else Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
                    name(Modifier.weight(1f).alignByBaseline())
                    ends(Modifier.alignByBaseline())
                }
                Box(contentAlignment = Alignment.CenterStart) {
                    val lines = if (stacked) 2 else 1
                    Text(words, style = Type.meta, color = brand.quiet, minLines = lines, maxLines = lines, overflow = TextOverflow.Ellipsis)
                    if (row == null) Box(Modifier.fillMaxWidth(0.55f).height(12.dp).clip(RoundedCornerShape(6.dp)).background(brand.active))
                }
                if (stacked) ends()
            }
        }
        if (stop != null && row != null) {
            var menu by remember { mutableStateOf(false) }
            Box {
                IconButton(onClick = { menu = true }, enabled = !stopping) { Icon(MoreIcon, contentDescription = "More for ${row.name}'s task", tint = brand.quiet) }
                DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                    DropdownMenuItem(text = { Text("Stop") }, leadingIcon = { Icon(StopIcon, null) }, onClick = { menu = false; stop() })
                }
            }
        }
    }
}

/** From this text size up a row's parts are a line each. */
internal const val STACKED = 1.5f
