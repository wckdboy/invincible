@file:OptIn(androidx.compose.material3.ExperimentalMaterial3Api::class)

package sh.invincible.bot.ui

import android.content.Intent
import android.net.Uri
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import sh.invincible.bot.app.AppModel
import sh.invincible.bot.core.AppAsk
import sh.invincible.bot.core.Json
import sh.invincible.bot.core.Price
import sh.invincible.bot.core.ProofSummary
import sh.invincible.bot.core.Ship
import sh.invincible.bot.core.Steps
import sh.invincible.bot.core.TaskWords
import sh.invincible.bot.core.TeamTask
import sh.invincible.bot.core.bool
import sh.invincible.bot.core.get
import sh.invincible.bot.core.int
import sh.invincible.bot.core.list
import sh.invincible.bot.core.string
import java.util.Locale

/*
 * A task's proof, summarised (DESIGN.md "The proof summary", core/ProofSummary.kt): on the thread, one calm line with
 * its verdict that opens it, in a sheet, or beside the thread on a tablet (the iPad's); in it, the verdict first, a segmented bar of every check, each gate and the
 * review with its result word, caveats, changed files with Inspect diff, cost, and its one next step in ink. Still:
 * nothing moves.
 */

/** Counted file changes from POST /api/team/changes (null when not fetched). */
internal fun changedFilesOf(changes: Json?): ProofSummary.Files? {
    val files = changes?.get("files")?.list ?: return null
    val added = files.sumOf { it["added"].int ?: 0 }
    val removed = files.sumOf { it["removed"].int ?: 0 }
    return ProofSummary.Files(files.size, added, removed)
}

/** The node name where the agent's VM runs (null if it has no VM). */
internal fun vmNodeName(app: AppModel, vm: Json?): String? {
    val nodeId = vm?.get("node")?.string ?: return null
    val fleet = app.fleet.value
    val paired = app.paired.value
    return fleet?.names?.get(nodeId)
        ?: if (nodeId == paired?.nodeId) (paired.nodeName ?: "this node") else "another node"
}

/**
 * The one-line proof strip in a task's thread: verdict mark, headline, gates/files summary, warning mark if any, and a
 * chevron opening the Proof summary sheet. Under it: its actions (Ship it…, Resume, Give again…), unless the summary is
 * already open beside it. [held]: its ship is under way, so it isn't offered.
 */
@Composable
internal fun ProofStrip(
    task: TeamTask,
    proof: Steps.Proof,
    changes: Json?,
    held: Boolean,
    onOpen: () -> Unit,
    ship: () -> Unit,
    again: () -> Unit,
    resume: () -> Unit,
    lead: Boolean = true,
    showActions: Boolean = true,
    showShippedLink: Boolean = true,
) {
    val brand = LocalBrand.current
    val context = LocalContext.current
    val verified = task.status == "done" && task.verified
    val summary = remember(task, proof, changes) { ProofSummary.of(task, proof, files = changedFilesOf(changes)) }
    val failed = summary.passed == false
    val answers = ProofSummary.lineAnswers(task, held)
    val warned = summary.caveats.isNotEmpty() || proof.sameModel
    val files = summary.files
    val parts = listOfNotNull(
        if (proof.gates.isNotEmpty()) "${proof.passed} of ${proof.gates.size} ${if (proof.gates.size == 1) "gate" else "gates"} passed" else null,
        files?.takeIf { it.files > 0 }?.let { f ->
            val diff = if (f.added != null && f.removed != null) " +${f.added} −${f.removed}" else ""
            "${f.files} ${if (f.files == 1) "file" else "files"}$diff"
        },
    )
    Column(
        Modifier
            .fillMaxWidth()
            .clip(MaterialTheme.shapes.large)
            .background(brand.raised)
            .padding(Space.s4)
            .semantics { contentDescription = listOfNotNull(summary.headline, summary.by).joinToString(". ") },
        verticalArrangement = Arrangement.spacedBy(Space.s3),
    ) {
        Row(
            Modifier
                .fillMaxWidth()
                .heightIn(min = Space.touch)
                .clip(MaterialTheme.shapes.small)
                .clickable(onClickLabel = "Open proof summary", onClick = onOpen)
                .semantics(mergeDescendants = true) { role = Role.Button },
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(Space.s2),
        ) {
            ProofMark(summary.passed)
            Text(
                buildAnnotatedString {
                    withStyle(SpanStyle(fontWeight = FontWeight.SemiBold, color = if (failed) brand.danger else brand.ink)) {
                        append(summary.headline)
                    }
                    for (part in parts) {
                        withStyle(SpanStyle(color = brand.quiet)) { append(" · $part") }
                    }
                },
                style = Type.rowTitle,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            if (warned) Icon(AlertIcon, contentDescription = "A warning, in its proof", modifier = Modifier.size(16.dp), tint = brand.needs)
            Icon(ChevronIcon, null, Modifier.size(18.dp), tint = brand.quiet)
        }
        val shipped = task.shipped
        val line = if (showShippedLink) Ship.line(shipped) else null
        if (showActions && (answers.isNotEmpty() || line?.url != null)) {
            FlowRow(horizontalArrangement = Arrangement.spacedBy(Space.s2), verticalArrangement = Arrangement.spacedBy(Space.s1)) {
                if (ProofSummary.Next.SHIP in answers) ActionButton("Ship it…", ship, primary = lead, icon = ExternalIcon)
                if (ProofSummary.Next.RESUME in answers) ActionButton(AppAsk.yesLabel(task, "resume"), resume, primary = false)
                if (ProofSummary.Next.AGAIN in answers) ActionButton("Give again…", again, primary = !verified && lead, icon = RetryIcon)
                if (line?.url != null) {
                    TextButton(
                        onClick = { context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(line.url))) },
                        modifier = Modifier.heightIn(min = Space.touch),
                    ) {
                        Icon(ExternalIcon, null, Modifier.size(16.dp))
                        Spacer(Modifier.width(Space.s1))
                        Text(line.text)
                    }
                }
            }
        }
    }
}

/** Verdict seal mark: check in ink, cross in red, dash while neutral. */
@Composable
private fun ProofMark(passed: Boolean?) {
    val brand = LocalBrand.current
    val bg = when (passed) {
        true -> brand.ink
        false -> brand.danger
        null -> brand.quiet
    }
    val fg = when (passed) {
        false -> Color.White
        else -> brand.paper
    }
    Box(Modifier.size(22.dp).clip(CircleShape).background(bg), contentAlignment = Alignment.Center) {
        Icon(
            when (passed) {
                true -> CheckIcon
                false -> CrossIcon
                null -> DashIcon
            },
            null,
            Modifier.size(14.dp),
            tint = fg,
        )
    }
}

/** The Proof summary modal bottom sheet: opens straight to the summary, with Inspect diff in-sheet. */
@Composable
internal fun ProofSummarySheet(
    task: TeamTask,
    proof: Steps.Proof,
    changes: Json?,
    held: Boolean,
    prices: Map<String, Price>?,
    where: String?,
    ship: () -> Unit,
    again: () -> Unit,
    resume: () -> Unit,
    approve: () -> Unit,
    onDismiss: () -> Unit,
) {
    var inspecting by remember { mutableStateOf(false) }
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = rememberFullSheet(),
        containerColor = MaterialTheme.colorScheme.surface,
    ) {
        if (inspecting) {
            DiffSheetContent(changes = changes, onBack = { inspecting = false })
        } else {
            ProofSummaryContent(
                task = task,
                proof = proof,
                changes = changes,
                held = held,
                prices = prices,
                where = where,
                onInspectDiff = if (!changes?.get("diff")?.string.isNullOrEmpty()) ({ inspecting = true }) else null,
                ship = { onDismiss(); ship() },
                again = { onDismiss(); again() },
                resume = { onDismiss(); resume() },
                approve = { onDismiss(); approve() },
                modifier = Modifier.verticalScroll(rememberScrollState()).navigationBarsPadding().padding(bottom = Space.s6),
            )
        }
    }
}

/**
 * The proof's summary beside the thread, where a wide screen has the room (the iPad's): the first of the task's details, on
 * their raised card, so its own lists are on the paper there; its diff opens over the thread.
 */
@Composable
internal fun ProofSummaryBeside(
    task: TeamTask,
    proof: Steps.Proof,
    changes: Json?,
    held: Boolean,
    prices: Map<String, Price>?,
    where: String?,
    ship: () -> Unit,
    again: () -> Unit,
    resume: () -> Unit,
    approve: () -> Unit,
) {
    var inspecting by rememberSaveable(task.id) { mutableStateOf(false) }
    val brand = LocalBrand.current
    CompositionLocalProvider(LocalBrand provides brand.copy(raised = brand.paper)) {
        ProofSummaryContent(
            task = task,
            proof = proof,
            changes = changes,
            held = held,
            prices = prices,
            where = where,
            onInspectDiff = if (!changes?.get("diff")?.string.isNullOrEmpty()) ({ inspecting = true }) else null,
            ship = ship,
            again = again,
            resume = resume,
            approve = approve,
            modifier = Modifier.padding(vertical = Space.s3),
        )
    }
    if (inspecting) {
        ModalBottomSheet(onDismissRequest = { inspecting = false }, sheetState = rememberFullSheet(), containerColor = MaterialTheme.colorScheme.surface) {
            DiffSheetContent(changes = changes, onBack = { inspecting = false })
        }
    }
}

/**
 * The calm proof summary itself (DESIGN.md "The proof summary"): PROOF eyebrow, verdict headline, what it rests on +
 * node in mono, segmented N/N bar, each check with its result word, steer/caveats, CHANGED FILES + Inspect diff, cost,
 * and one full-width primary next action.
 */
@Composable
internal fun ProofSummaryContent(
    task: TeamTask,
    proof: Steps.Proof,
    changes: Json?,
    held: Boolean,
    prices: Map<String, Price>?,
    where: String?,
    onInspectDiff: (() -> Unit)?,
    ship: () -> Unit,
    again: () -> Unit,
    resume: () -> Unit,
    approve: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val brand = LocalBrand.current
    val context = LocalContext.current
    val s = remember(task, proof, changes, where) {
        ProofSummary.of(task, proof, where = where, files = changedFilesOf(changes))
    }
    val cost = if (prices != null || task.record == null) Steps.costWords(task.budgetUsd, task.record, prices ?: emptyMap()) else ""
    val allFiles = changes?.get("files")?.list ?: emptyList()
    val shownFiles = allFiles.take(6)

    Column(
        Modifier.fillMaxWidth().then(modifier).padding(horizontal = Space.margin),
        verticalArrangement = Arrangement.spacedBy(Space.s4),
    ) {
        // ---- Head: PROOF eyebrow, verdict headline, line + node, reason, segmented N / N ----
        Column(verticalArrangement = Arrangement.spacedBy(Space.s2)) {
            Text("PROOF", style = Type.eyebrow, color = brand.quiet, modifier = Modifier.semantics { heading() })
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
                if (s.passed != null) ProofMark(s.passed)
                Text(
                    s.headline,
                    style = Type.title.copy(fontSize = 20.sp, lineHeight = 26.sp),
                    color = if (s.passed == false) brand.danger else brand.ink,
                )
            }
            Text(
                buildAnnotatedString {
                    append(s.line)
                    s.where?.let { node ->
                        append(" · on ")
                        withStyle(Type.monoInline.copy(color = brand.ink)) { append(node) }
                    }
                },
                style = Type.meta,
                color = brand.quiet,
            )
            s.by?.let { reason ->
                val sentence = reason.replaceFirstChar { it.uppercase(Locale.ROOT) } + if (reason.last() in ".!?”") "" else "."
                Text(sentence, style = Type.meta, color = brand.quiet)
            }
            // Segmented progress bar + "N / M" in tabular sans
            Row(
                Modifier
                    .fillMaxWidth()
                    .padding(top = Space.s1)
                    .semantics(mergeDescendants = true) { contentDescription = "${s.done} of ${s.of} checks passed" },
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(Space.s3),
            ) {
                Row(Modifier.weight(1f), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                    for (seg in s.segments) {
                        Box(
                            Modifier
                                .weight(1f)
                                .height(4.dp)
                                .clip(RoundedCornerShape(2.dp))
                                .background(
                                    when (seg) {
                                        Steps.GateState.PASSED -> brand.ink
                                        Steps.GateState.FAILED -> brand.danger
                                        Steps.GateState.RUNNING, Steps.GateState.WAITING -> brand.line
                                    },
                                ),
                        ) {
                            if (seg == Steps.GateState.RUNNING) {
                                Box(Modifier.fillMaxWidth(0.5f).fillMaxHeight().background(brand.ink))
                            }
                        }
                    }
                }
                Text("${s.done} / ${s.of}", style = Type.meta, color = brand.quiet)
            }
        }

        // ---- Each check: command / review + result word ----
        Column(
            Modifier
                .fillMaxWidth()
                .clip(MaterialTheme.shapes.large)
                .background(brand.raised)
                .padding(horizontal = Space.s4, vertical = Space.s2),
        ) {
            s.checks.forEachIndexed { idx, check ->
                if (idx > 0) Hairline()
                ProofCheckRow(check)
            }
        }

        // ---- Steer note & caveats ----
        if (task.steered) {
            Row(horizontalArrangement = Arrangement.spacedBy(Space.s2), verticalAlignment = Alignment.Top) {
                Icon(SendIcon, null, Modifier.padding(top = 2.dp).size(14.dp), tint = brand.quiet)
                Text("Judged against its brief and your steer.", style = Type.meta, color = brand.quiet)
            }
        }
        for (caveat in s.caveats) {
            Row(horizontalArrangement = Arrangement.spacedBy(Space.s2), verticalAlignment = Alignment.Top) {
                Icon(AlertIcon, null, Modifier.padding(top = 2.dp).size(14.dp), tint = brand.needs)
                Text(caveat, style = Type.meta, color = brand.ink)
            }
        }

        // ---- Changed files ----
        val files = s.files
        if (files != null && files.files > 0) {
            Column(verticalArrangement = Arrangement.spacedBy(Space.s2)) {
                Row(
                    Modifier.fillMaxWidth().semantics(mergeDescendants = true) { heading() },
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text("CHANGED FILES", style = Type.eyebrow, color = brand.quiet)
                    if (files.added != null && files.removed != null) {
                        Text(
                            buildAnnotatedString {
                                withStyle(SpanStyle(color = brand.done)) { append("+${files.added}") }
                                append(" ")
                                withStyle(SpanStyle(color = brand.danger)) { append("−${files.removed}") }
                            },
                            style = Type.meta,
                        )
                    } else {
                        Text("${files.files}", style = Type.meta, color = brand.quiet)
                    }
                }
                if (shownFiles.isNotEmpty()) {
                    Column(
                        Modifier
                            .fillMaxWidth()
                            .clip(MaterialTheme.shapes.large)
                            .background(brand.raised)
                            .padding(horizontal = Space.s4, vertical = Space.s2),
                    ) {
                        shownFiles.forEachIndexed { idx, file ->
                            if (idx > 0) Hairline()
                            val path = file["path"].string ?: ""
                            val added = file["added"].int
                            val removed = file["removed"].int
                            Row(
                                Modifier.fillMaxWidth().padding(vertical = Space.s2),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(Space.s2),
                            ) {
                                Icon(FileIcon, null, Modifier.size(14.dp), tint = brand.quiet)
                                Text(path, style = Type.mono, color = brand.ink, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                                if (added == null) {
                                    Text("binary", style = Type.small, color = brand.quiet)
                                } else {
                                    Text(
                                        buildAnnotatedString {
                                            if (added > 0) withStyle(SpanStyle(color = brand.done)) { append("+$added") }
                                            if (added > 0 && (removed ?: 0) > 0) append(" ")
                                            if ((removed ?: 0) > 0) withStyle(SpanStyle(color = brand.danger)) { append("−$removed") }
                                        },
                                        style = Type.small,
                                    )
                                }
                            }
                        }
                    }
                }
                if (allFiles.size > shownFiles.size) {
                    Text("and ${allFiles.size - shownFiles.size} more", style = Type.meta, color = brand.quiet)
                } else if (changes == null) {
                    Text("${files.files} ${if (files.files == 1) "file" else "files"} kept", style = Type.meta, color = brand.quiet)
                }
                if (onInspectDiff != null) {
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .heightIn(min = Space.touch)
                            .clip(MaterialTheme.shapes.large)
                            .background(brand.raised)
                            .clickable(onClick = onInspectDiff)
                            .semantics(mergeDescendants = true) { role = Role.Button }
                            .padding(horizontal = Space.s4),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Text("Inspect diff", style = Type.rowTitle, color = brand.ink)
                        Icon(ChevronIcon, null, Modifier.size(16.dp), tint = brand.quiet)
                    }
                }
            }
        }

        // ---- Footer: cost + one full-width next action in ink ----
        val nextAction: Pair<String, () -> Unit>? = when (s.next) {
            ProofSummary.Next.SHIP -> if (!held) "Ship it…" to ship else null
            ProofSummary.Next.AGAIN -> "Give again…" to again
            ProofSummary.Next.RESUME -> AppAsk.yesLabel(task, "resume") to resume
            ProofSummary.Next.APPROVE -> AppAsk.yesLabel(task, "approve") to approve
            ProofSummary.Next.SHIPPED -> s.shipped?.url?.let { url ->
                s.shipped.text to { context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url))) }
            }
            null -> null
        }
        if (cost.isNotEmpty() || nextAction != null) {
            Column(verticalArrangement = Arrangement.spacedBy(Space.s3)) {
                if (cost.isNotEmpty()) Text(cost, style = Type.meta, color = brand.quiet)
                if (nextAction != null) {
                    Button(
                        onClick = nextAction.second,
                        modifier = Modifier.fillMaxWidth().heightIn(min = Space.touch),
                        colors = ButtonDefaults.buttonColors(containerColor = brand.ink, contentColor = brand.onInk),
                    ) {
                        Text(nextAction.first, style = Type.rowTitle.copy(fontWeight = FontWeight.SemiBold))
                    }
                }
            }
        }
    }
}

@Composable
private fun ProofCheckRow(check: ProofSummary.Check) {
    val brand = LocalBrand.current
    val (icon, iconTint) = when (check.state) {
        Steps.GateState.PASSED -> CheckIcon to brand.ink
        Steps.GateState.FAILED -> CrossIcon to brand.danger
        Steps.GateState.RUNNING -> PlayIcon to brand.ink
        Steps.GateState.WAITING -> ClockIcon to brand.quiet
    }
    val wordColor = when (check.state) {
        Steps.GateState.FAILED -> brand.danger
        Steps.GateState.PASSED, Steps.GateState.RUNNING -> brand.ink
        Steps.GateState.WAITING -> brand.quiet
    }
    // (At large text its result word is under it: beside it, in a tablet's details, the two broke each other's words.)
    val stacked = LocalDensity.current.fontScale >= 1.3f
    val lines = if (stacked) Int.MAX_VALUE else 3
    @Composable
    fun word(modifier: Modifier = Modifier) = Text(check.word.uppercase(Locale.ROOT), modifier, style = Type.eyebrow, color = wordColor)
    Row(
        Modifier.fillMaxWidth().padding(vertical = Space.s3),
        verticalAlignment = Alignment.Top,
        horizontalArrangement = Arrangement.spacedBy(Space.s2),
    ) {
        Icon(icon, null, Modifier.padding(top = 2.dp).size(14.dp), tint = iconTint)
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(
                check.title,
                style = if (check.kind == ProofSummary.Kind.GATE) Type.mono else Type.rowTitle,
                color = brand.ink,
                maxLines = lines,
                overflow = TextOverflow.Ellipsis,
            )
            if (check.facts.isNotEmpty()) {
                Text(
                    check.facts,
                    style = if (check.kind == ProofSummary.Kind.GATE) Type.small else Type.meta,
                    color = brand.quiet,
                    maxLines = lines,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            if (stacked) word()
        }
        if (!stacked) word(Modifier.padding(top = 2.dp))
    }
}

/** The task's diff inside the Proof sheet, reached by Inspect diff; Back returns to the proof summary. */
@Composable
private fun DiffSheetContent(changes: Json?, onBack: () -> Unit) {
    val brand = LocalBrand.current
    val diff = changes?.get("diff")?.string.orEmpty()
    val cut = changes?.get("cut")?.bool == true
    val redacted = changes?.get("redacted")?.bool == true
    Column(
        Modifier
            .fillMaxWidth()
            .navigationBarsPadding()
            .padding(bottom = Space.s6),
        verticalArrangement = Arrangement.spacedBy(Space.s2),
    ) {
        Row(
            Modifier
                .fillMaxWidth()
                .heightIn(min = Space.touch)
                .clickable(onClick = onBack)
                .semantics(mergeDescendants = true) { role = Role.Button }
                .padding(horizontal = Space.margin),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(Space.s2),
        ) {
            Icon(BackIcon, contentDescription = "Back to proof", modifier = Modifier.size(18.dp), tint = brand.ink)
            Text("Changes", style = Type.title, color = brand.ink)
        }
        if (cut || redacted) {
            val notes = listOfNotNull(
                if (cut) "The diff is cut: only its beginning is here." else null,
                if (redacted) "Something that looked like a key was redacted." else null,
            ).joinToString(" ")
            Text(notes, style = Type.meta, color = brand.quiet, modifier = Modifier.padding(horizontal = Space.margin))
        }
        Column(
            Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .horizontalScroll(rememberScrollState())
                .padding(horizontal = Space.margin, vertical = Space.s2),
        ) {
            val lines = remember(diff) { diff.split("\n").take(600) }
            for (line in lines) {
                val color = when {
                    line.startsWith("+") && !line.startsWith("+++") -> brand.ink
                    line.startsWith("-") && !line.startsWith("---") -> brand.danger
                    line.startsWith("@@") || line.startsWith("diff ") -> brand.quiet
                    else -> brand.quiet
                }
                Text(line, style = Type.mono, color = color, softWrap = false)
            }
        }
    }
}
