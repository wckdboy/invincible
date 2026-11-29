package sh.invincible.bot.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.FilterChip
import androidx.compose.material3.FilterChipDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay
import sh.invincible.bot.app.AppModel
import sh.invincible.bot.core.AgentState
import sh.invincible.bot.core.Steps
import sh.invincible.bot.core.Work
import sh.invincible.bot.core.AgentMark
import androidx.compose.ui.unit.sp

/*
 * What the lists' rows share: the minute their ages are said against, the work by attention, a project's badge, how a
 * task's row looks (its project's line, its tick), a hairline and a section's head. The work's own page and its rows went
 * with the list as home (28 November 2026); a task's thread and an agent's page draw its tasks with these. What the rows
 * say is core/Work.kt's; this only draws them. Nothing is asked of the node per row.
 */

/** The minute now, moving on each minute while it is on screen ("4m" ages): what the rows' ages are said against. */
@Composable
fun rememberMinute(): Long {
    val minute = remember { mutableLongStateOf(System.currentTimeMillis() / 60_000) }
    LaunchedEffect(Unit) {
        while (true) {
            delay(60_000 - System.currentTimeMillis() % 60_000 + 50)
            minute.longValue = System.currentTimeMillis() / 60_000
        }
    }
    return minute.longValue
}

/** The work by attention as the app has it now (null: the team isn't known yet). */
@Composable
fun rememberWork(app: AppModel): Work.Attended? {
    val table by app.table.collectAsState()
    val inbox by app.inbox.collectAsState()
    val projects by app.projects.collectAsState()
    val minute = rememberMinute()
    val snapshot = table.snapshot ?: return null
    return remember(table, inbox.actions, projects, minute) {
        Work.attended(snapshot.agents, table.tasks, snapshot.seen, projects, app.asks(), System.currentTimeMillis())
    }
}

/** A project's badge: its letter on a small tile (other work's is an empty, dashed one). */
@Composable
fun ProjectBadge(project: Work.Project, size: Dp = 16.dp) {
    val brand = LocalBrand.current
    val shape = RoundedCornerShape(4.dp)
    Box(
        Modifier
            .defaultMinSize(size, size)
            .clip(shape)
            .then(
                if (project.badge.isEmpty()) {
                    val dash = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.55f)
                    Modifier.drawBehind {
                        val w = 1.dp.toPx()
                        drawRoundRect(
                            dash,
                            topLeft = androidx.compose.ui.geometry.Offset(w / 2, w / 2),
                            size = androidx.compose.ui.geometry.Size(this.size.width - w, this.size.height - w),
                            cornerRadius = androidx.compose.ui.geometry.CornerRadius(4.dp.toPx()),
                            style = androidx.compose.ui.graphics.drawscope.Stroke(width = w, pathEffect = androidx.compose.ui.graphics.PathEffect.dashPathEffect(floatArrayOf(2.5.dp.toPx(), 2.dp.toPx()))),
                        )
                    }
                } else Modifier.background(brand.ink.copy(alpha = 0.08f)),
            )
            .clearAndSetSemantics { },
        contentAlignment = Alignment.Center,
    ) {
        if (project.badge.isNotEmpty()) Text(project.badge, style = Type.badge, color = brand.ink, modifier = Modifier.padding(horizontal = 3.dp))
    }
}

/**
 * What a task's row shows, as the web's workRow (views/work-rows.ts): its project's line only where the work names
 * projects (Work.namesProjects; else two lines, its title with how it stands, then its agent with what it is doing); a
 * tick before its word for proven work alone, else a dot of its tone; what it came to, unless its word says it already
 * ("Gave up", never "gave up" again under it).
 */
internal data class RowLook(val projectLine: Boolean, val tick: Boolean, val detail: String)

internal fun rowLook(row: Work.Row, named: Boolean): RowLook = RowLook(
    projectLine = named,
    tick = row.verdict?.verdict == Steps.Verdict.PROVEN,
    detail = row.detail.takeUnless { it.isEmpty() || it.equals(row.word, ignoreCase = true) } ?: "",
)

/** A hairline between two things in a list (the primary's 1 px borders). */
@Composable
fun Hairline(modifier: Modifier = Modifier, inset: Dp = 0.dp) {
    androidx.compose.material3.HorizontalDivider(modifier.padding(start = inset), thickness = Dp.Hairline, color = LocalBrand.current.line)
}

/** A section's head in a list (the iPhone's): its name in small capitals, tracked, and how many; in its tone (the ink for
 * what needs you, red for what failed), else grey. */
@Composable
fun SectionHead(text: String, count: Int? = null, tone: Color? = null, modifier: Modifier = Modifier) {
    val color = tone ?: MaterialTheme.colorScheme.onSurfaceVariant
    val style = Type.section.copy(fontWeight = androidx.compose.ui.text.font.FontWeight.Bold, letterSpacing = 0.9.sp, fontFeatureSettings = "tnum")
    Row(
        modifier.fillMaxWidth().padding(horizontal = Space.margin).padding(top = Space.s4, bottom = Space.s1).clearAndSetSemantics {
            heading()
            contentDescription = listOfNotNull(text, count?.toString()).joinToString(", ")
        },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(Space.s2),
    ) {
        Text(text.uppercase(), style = style, color = color)
        count?.let { Text("$it", style = style, color = color) }
    }
}
