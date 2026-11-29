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
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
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
import sh.invincible.bot.core.Agent
import sh.invincible.bot.core.Given
import sh.invincible.bot.core.TeamTask
import java.util.Locale

/*
 * The tasks your agent gave the agents from a chat, as one compact card under the answer that gave them (DESIGN.md
 * "The tasks it gave, as one card", core/Given.kt): an eyebrow head with the count and standing, one 56 dp row per
 * task (still 24 dp face, name, verdict + one-line result or title, trailing shipped mark and duration/state in
 * tabular sans), a matching-height quiet row while a task isn't in the team yet so nothing shifts, and the run
 * timeline folded at its foot (RunTimelineView). Still.
 */

@Composable
internal fun GivenCard(
    ids: List<String>,
    tasks: List<TeamTask>,
    agents: List<Agent>,
    removed: List<Pair<String, String>>,
    openTask: (String) -> Unit,
    footer: (@Composable () -> Unit)? = null,
) {
    if (ids.isEmpty()) return
    val brand = LocalBrand.current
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
            if (row != null) {
                GivenTaskRow(row) { openTask(row.id) }
            } else {
                GivenWaitingRow { openTask(id) }
            }
        }
        // (The run as one picture, folded: drawn once opened. Its fold is there from the first frame, so nothing moves.)
        HorizontalDivider(color = brand.line, thickness = 0.5.dp)
        RunTimelineFold(ids, tasks, agents)
        if (footer != null) {
            HorizontalDivider(color = brand.line, thickness = 0.5.dp)
            footer()
        }
    }
}

@Composable
private fun GivenTaskRow(row: Given.Row, onClick: () -> Unit) {
    val brand = LocalBrand.current
    val endText = listOfNotNull(row.shipped, row.end.takeIf { it.isNotEmpty() }).joinToString(" · ")
    val lineText = buildAnnotatedString {
        if (row.verdict != null) {
            withStyle(SpanStyle(color = if (row.tone == Given.Tone.FAILED) brand.danger else brand.quiet, fontWeight = FontWeight.Medium)) {
                append("${row.verdict} · ")
            }
        }
        append(row.line)
    }
    Row(
        Modifier
            .fillMaxWidth()
            .clickable(onClickLabel = "Open ${row.name}'s task", onClick = onClick)
            .semantics(mergeDescendants = true) { role = Role.Button }
            .heightIn(min = 56.dp)
            .padding(horizontal = 14.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(Space.s3),
    ) {
        AgentMarkView(row.assignee, row.avatar, 24.dp, description = null, dot = false)
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(
                row.name,
                style = Type.rowTitle.copy(fontWeight = FontWeight.SemiBold),
                color = brand.ink,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                lineText,
                style = Type.meta,
                color = brand.quiet,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        if (endText.isNotEmpty()) {
            Text(
                endText,
                style = Type.small,
                color = if (row.tone == Given.Tone.WORK) brand.ink else brand.quiet,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.widthIn(max = 140.dp),
            )
        }
    }
}

/** A task the chat gave that the team snapshot hasn't returned yet: same 56 dp height, still, zero shift. */
@Composable
private fun GivenWaitingRow(onClick: () -> Unit) {
    val brand = LocalBrand.current
    Row(
        Modifier
            .fillMaxWidth()
            .clickable(onClick = onClick)
            .semantics(mergeDescendants = true) {
                role = Role.Button
                contentDescription = "A task it gave, being read"
            }
            .heightIn(min = 56.dp)
            .padding(horizontal = 14.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(Space.s3),
    ) {
        Box(Modifier.size(24.dp).clip(CircleShape).background(brand.active))
        Box(Modifier.fillMaxWidth(0.55f).height(12.dp).clip(RoundedCornerShape(6.dp)).background(brand.active))
    }
}
