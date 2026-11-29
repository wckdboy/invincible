package sh.invincible.bot.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import sh.invincible.bot.core.Agent
import sh.invincible.bot.core.AgentMark
import sh.invincible.bot.core.Glass
import sh.invincible.bot.core.RunTimeline
import sh.invincible.bot.core.TeamTask

/*
 * A run's timeline under the card of the tasks an answer gave (DESIGN.md "The run timeline", core/RunTimeline.kt, the
 * PWA's views/run-timeline.ts): its fold says Run timeline and the run's length; opened, a bar for each agent over the
 * run's own time in that agent's colour (red where its work didn't pass, an outline while it waits), the marks along the
 * top (the first and last alone below 440 dp of its own width), then the run's events with their clock times in mono.
 * Drawn once opened, to the moment it was drawn, and again as the team moves on. Nothing in it moves.
 */

@Composable
internal fun RunTimelineFold(ids: List<String>, tasks: List<TeamTask>, agents: List<Agent>) {
    val brand = LocalBrand.current
    var open by rememberSaveable(ids.firstOrNull()) { mutableStateOf(false) }
    // (Its time is the moment it was drawn: the team moving on, or opening it, draws it again.)
    val timeline = remember(ids, tasks, agents, open) { RunTimeline.of(ids, tasks, agents, System.currentTimeMillis()) }
    Column(Modifier.fillMaxWidth()) {
        Row(
            Modifier
                .fillMaxWidth()
                .clickable(onClickLabel = if (open) "Fold the run timeline" else "Open the run timeline") { open = !open }
                .semantics(mergeDescendants = true) {
                    role = Role.Button
                    stateDescription = if (open) "Open" else "Folded"
                }
                .heightIn(min = 44.dp)
                .padding(horizontal = 14.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Icon(ChevronIcon, null, Modifier.size(14.dp).rotate(if (open) 90f else 0f), tint = brand.quiet)
            Text("Run timeline", style = Type.meta, color = brand.quiet, modifier = Modifier.weight(1f))
            Text(timeline.span, style = Type.small, color = brand.quiet)
        }
        if (open) RunTimelineView(timeline)
    }
}

private val WHO = 96.dp
private val LEN = 56.dp

@Composable
internal fun RunTimelineView(t: RunTimeline.Timeline, headed: Boolean = false) {
    val brand = LocalBrand.current
    val dark = brand.paper.luminance() < 0.5f
    BoxWithConstraints(Modifier.fillMaxWidth().padding(start = 14.dp, end = 14.dp, top = 2.dp, bottom = 14.dp)) {
        // (Narrow, its first and last marks alone: five would run together.)
        val narrow = maxWidth < 440.dp
        Column(verticalArrangement = Arrangement.spacedBy(Space.s3)) {
            if (headed) {
                Row(Modifier.fillMaxWidth().semantics { heading() }, verticalAlignment = Alignment.CenterVertically) {
                    Text("RUN TIMELINE", style = Type.eyebrow, color = brand.quiet, modifier = Modifier.weight(1f))
                    Text(t.span, style = Type.small, color = brand.quiet)
                }
            }
            val said = "${t.bars.size} ${if (t.bars.size == 1) "agent" else "agents"} over ${t.span}: " + t.bars.joinToString("; ") { "${it.name}, ${it.label}" }
            Column(Modifier.fillMaxWidth().semantics(mergeDescendants = true) { contentDescription = said }, verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Row(Modifier.fillMaxWidth()) {
                    Spacer(Modifier.width(WHO + Space.s2))
                    Ticks(if (narrow) t.ticks.filter { it.x == 0.0 || it.x == 1.0 } else t.ticks, Modifier.weight(1f))
                    Spacer(Modifier.width(LEN + Space.s2))
                }
                for (bar in t.bars) {
                    val color = when (bar.tone) {
                        RunTimeline.Tone.FAILED -> brand.danger
                        else -> remember(bar.assignee, bar.avatar, dark) { hue(AgentMark.PALETTE[Glass.of(bar.assignee, bar.avatar).color].let { if (dark) it.dark else it.light }) }
                    }
                    Row(Modifier.fillMaxWidth().heightIn(min = 24.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
                        Row(Modifier.width(WHO), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            AgentMarkView(bar.assignee, bar.avatar, 16.dp, description = null, dot = false)
                            Text(bar.name, style = Type.meta.copy(fontWeight = FontWeight.Medium), color = brand.ink, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                        Track(bar, color, brand.line, brand.quiet.copy(alpha = 0.55f), Modifier.weight(1f))
                        Text(
                            bar.label,
                            style = Type.small,
                            color = if (bar.tone == RunTimeline.Tone.WORK) brand.ink else brand.quiet,
                            textAlign = TextAlign.End,
                            maxLines = 1,
                            modifier = Modifier.width(LEN),
                        )
                    }
                }
            }
            if (t.events.isNotEmpty()) {
                Column(Modifier.fillMaxWidth()) {
                    HorizontalDivider(color = brand.line, thickness = 0.5.dp)
                    for (event in t.events) {
                        val failed = event.tone == RunTimeline.EventTone.FAILED
                        Row(Modifier.fillMaxWidth().padding(vertical = 6.dp).semantics(mergeDescendants = true) {}, horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
                            Text(event.time, style = Type.mono.copy(lineHeight = 18.sp), color = brand.quiet, modifier = Modifier.width(64.dp))
                            Text(
                                buildAnnotatedString {
                                    withStyle(SpanStyle(color = brand.ink, fontWeight = FontWeight.SemiBold)) { append(event.who) }
                                    append(" ${event.text}")
                                },
                                style = Type.meta.copy(lineHeight = 18.sp),
                                color = if (failed) brand.danger else brand.quiet,
                                modifier = Modifier.weight(1f),
                            )
                        }
                    }
                }
            }
        }
    }
}

/** The marks along the top: each at its quarter, the first from the track's start and the last to its end. */
@Composable
private fun Ticks(ticks: List<RunTimeline.Tick>, modifier: Modifier) {
    val brand = LocalBrand.current
    Layout(
        content = { for (tick in ticks) Text(tick.label, style = Type.small.copy(fontSize = 10.5.sp, lineHeight = 16.sp), color = brand.quiet, maxLines = 1) },
        modifier = modifier.height(16.dp),
    ) { measurables, constraints ->
        val placeables = measurables.map { it.measure(constraints.copy(minWidth = 0)) }
        val width = constraints.maxWidth
        layout(width, 16.dp.roundToPx()) {
            placeables.forEachIndexed { i, p ->
                val x = ticks[i].x
                val left = when (x) {
                    0.0 -> 0
                    1.0 -> width - p.width
                    else -> (x * width - p.width / 2.0).toInt()
                }
                p.placeRelative(left.coerceIn(0, maxOf(0, width - p.width)), 0)
            }
        }
    }
}

/** One agent's track, ruled at each quarter, with its bar: filled in its colour, or an outline where it waits. */
@Composable
private fun Track(bar: RunTimeline.Bar, color: Color, rule: Color, outline: Color, modifier: Modifier) {
    Canvas(modifier.height(12.dp)) {
        val w = size.width
        val h = size.height
        val hair = 1.dp.toPx()
        for (q in 0..3) drawRect(rule, Offset(w * q / 4f, 0f), Size(hair, h))
        drawRect(rule, Offset(w - hair, 0f), Size(hair, h))
        val inset = 2.dp.toPx()
        val least = 6.dp.toPx()
        val barWidth = maxOf(least, ((bar.x1 - bar.x0) * w).toFloat())
        val left = (bar.x0 * w).toFloat().coerceIn(0f, maxOf(0f, w - barWidth))
        val radius = CornerRadius(4.dp.toPx())
        if (bar.tone == RunTimeline.Tone.WAITING) {
            val stroke = 1.5.dp.toPx()
            drawRoundRect(outline, Offset(left + stroke / 2, inset + stroke / 2), Size(barWidth - stroke, h - 2 * inset - stroke), radius, style = Stroke(stroke))
        } else {
            drawRoundRect(color, Offset(left, inset), Size(barWidth, h - 2 * inset), radius)
        }
    }
}

private fun hue(hex: String): Color = Color(android.graphics.Color.parseColor(hex))
