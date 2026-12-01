@file:OptIn(androidx.compose.material3.ExperimentalMaterial3Api::class, androidx.compose.material3.ExperimentalMaterial3ExpressiveApi::class)

package sh.invincible.bot.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import sh.invincible.bot.app.AppModel
import sh.invincible.bot.core.AppAsk
import sh.invincible.bot.core.Handed
import sh.invincible.bot.core.Json
import sh.invincible.bot.core.NodeError
import sh.invincible.bot.core.Once
import sh.invincible.bot.core.Receipts
import sh.invincible.bot.core.ResultWords
import sh.invincible.bot.core.Roster
import sh.invincible.bot.core.Speaker
import sh.invincible.bot.core.Steps
import sh.invincible.bot.core.TaskWords
import sh.invincible.bot.core.TeamTask
import sh.invincible.bot.core.ThisDevice
import sh.invincible.bot.core.TrailEntry
import sh.invincible.bot.core.Work
import sh.invincible.bot.core.bool
import sh.invincible.bot.core.get
import sh.invincible.bot.core.int
import sh.invincible.bot.core.list
import sh.invincible.bot.core.long
import sh.invincible.bot.core.string
import sh.invincible.bot.core.Primary
import sh.invincible.bot.core.ProofSummary
import sh.invincible.bot.core.AgentMark

/*
 * A task as a thread of its own (your words, 26 November 2026: "project/tasks/coding t3code style for the agents"), as
 * T3 Code has a thread: what it is (its project, its title), who gave it and the brief, its agent's work folded into steps
 * ("Worked for 6m 12s ›"; while it works, the steps as they come and one live line), an outward step asking in place, what
 * the agent said, and then, apart from the agent's words and in its own colour, what proves it (the Verified card: each
 * gate's command and how it ended, the reviewer that didn't write it, its changes, its cost, and Ship it). Beside it on a
 * wide screen, and in a sheet on a phone, its details. The web's views/task.ts; everything is what the app already reads:
 * the team, the task's trail (POST /api/team/trail: the runner's own lines, never the agent's account), its conversation
 * (POST /api/team/room), its changes (POST /api/team/changes), your prices.
 */

/** A trail that could not be read is asked for again after three of these. */
private const val EVERY_MS = 1500L

/** Whether the details card is beside the thread on a wide screen: closed until you open it (I10's 16dae258), then as you
 * left it while the app is open. */
private var detailsShown by mutableStateOf(false)

@Composable
fun TaskScreen(app: AppModel, id: String, nav: Nav, wide: Boolean, roomy: Boolean) {
    val table by app.table.collectAsState()
    val inbox by app.inbox.collectAsState()
    val prices by app.prices.collectAsState()
    val projects by app.projects.collectAsState()
    val snapshot = table.snapshot
    val task = table.tasks.firstOrNull { it.id == id }
    val scope = rememberCoroutineScope()
    var trail by remember(id) { mutableStateOf(Steps.Trail()) }
    var trailRead by remember(id) { mutableStateOf(false) }
    var room by remember(id) { mutableStateOf<Json?>(null) }
    var changes by remember(id) { mutableStateOf<Json?>(null) }
    var problem by remember(id) { mutableStateOf<String?>(null) }
    // (What is open over it stays as the screen is drawn anew, turned or in another theme.)
    var sheet by rememberSaveable(id) { mutableStateOf(false) }
    var proofSheet by rememberSaveable(id) { mutableStateOf(false) }
    var giving by rememberSaveable(id) { mutableStateOf(false) }
    var shipping by rememberSaveable(id) { mutableStateOf(false) }
    // Ship it… on its notification (behind the phone's unlock): its ship is asked as the page opens, where it can be.
    val shipAsked by app.shipAsked.collectAsState()
    LaunchedEffect(shipAsked, task) {
        if (shipAsked != id || task == null) return@LaunchedEffect
        app.shipAsked.value = null
        if ("ship" in TaskWords.actions(task) && app.ships.offered(task.id)) shipping = true
    }
    // (Why an answer of yours here didn't go through, said over the box.)
    var trouble by rememberSaveable(id) { mutableStateOf<String?>(null) }
    // (A yes to a connected app's, and which: the whole of what it asks, over the page, before it.)
    var reviewing by rememberSaveable(id) { mutableStateOf<String?>(null) }
    fun answer(action: String) {
        if (AppAsk.wholeFirst(task, action)) reviewing = action
        else task?.let { app.launch { trouble = app.answerTask(it, action) } }
    }
    val list = rememberLazyListState()
    val status = task?.status

    // ---- reading what it did: its trail, page by page, as it opens; then again only when its own entry in the team
    // answer changes (a step, a steer, its end: the node writes each line with its task's entry, in one transaction), so
    // a task at rest is never asked again; while the stream is down the team is read every few seconds, its entry with
    // it. A read that fails is tried again after a pause. ----
    LaunchedEffect(id, task) {
        val c = app.client ?: return@LaunchedEffect
        while (true) {
            val page = try {
                c.post("/api/team/trail", Json.obj("task" to id, "after" to trail.after))
            } catch (e: NodeError) {
                problem = e.message
                trailRead = true
                delay(EVERY_MS * 3)
                continue
            }
            val before = trail
            trail = Steps.take(trail, page["entries"].list.map(TrailEntry::of))
            trailRead = true
            problem = null
            // (Caught up, at work or ended: read again when its entry moves.)
            if (Steps.next(page["task"]["status"].string ?: status ?: "", page["more"].bool == true, trail !== before) != Steps.Next.NOW) break
        }
    }
    // Its conversation: what was said since it was given, read as it opens, then again as the live stream says the team
    // moved (its replies), as the web's thread follows it: no oftener than every two seconds, on a timer only while the
    // stream is down. At rest, ended or not, it asks nothing.
    suspend fun readRoom(): Boolean {
        val r = task?.room ?: return false
        val got = runCatching { app.client?.post("/api/team/room", Json.obj("id" to r)) }.getOrNull() ?: return false
        room = got
        return true
    }
    LaunchedEffect(id, task?.room) { readRoom() }
    FollowTopics(app, listOf("team"), task?.room, everyMs = 2_000, gapMs = 2_000) { readRoom() }
    // What it changed, where this device may look into its agent's VM: asked once, and again as the work moves on.
    val agent = snapshot?.agents?.firstOrNull { it.id == task?.assignee }
    LaunchedEffect(id, status, task?.changes?.files) {
        if (task == null || agent?.repository == null || status == "proposed" || status == "queued") return@LaunchedEffect
        runCatching { app.client?.post("/api/team/changes", Json.obj("id" to task.assignee, "task" to task.id)) }.getOrNull()?.let { changes = it }
    }
    // On screen, an ended task's result is read: no longer new to you, on any device (Work.seenOnOpen).
    LaunchedEffect(id, trailRead, task?.updatedAt) {
        if (!trailRead || snapshot == null) return@LaunchedEffect
        Work.seenOnOpen(id, table.tasks, snapshot.seen)?.let { who -> runCatching { app.seen(who) } }
    }

    if (snapshot == null || task == null) {
        Column(Modifier.fillMaxSize()) {
            PageBar(if (snapshot == null) "" else "This task isn't here", { nav.back() })
            Waiting(
                when {
                    snapshot == null && app.problem.collectAsState().value != null -> "The work can't be read just now."
                    snapshot == null -> "Asking your node…"
                    else -> "It may have been given on another node, or its agent was removed. Work, at the roster's foot, has every task, by what needs you."
                },
            )
        }
        return
    }
    val name = agent?.name ?: snapshot.removed.firstOrNull { it.first == task.assignee }?.second ?: task.assignee
    // (Who it came by: another node, as your fleet names it; the agent that wrote it, or yours, by its name.)
    val fleet by app.fleet.collectAsState()
    val node = Handed.node(task, fleet?.names)
    val nameOf = Roster.namesIn(snapshot)
    val proposer = task.proposedBy?.let { by -> if (by == Primary.HANDLE) Primary.name else snapshot.agents.firstOrNull { it.id == by }?.name ?: by }
    val project = Work.projectsOfAgents(snapshot.agents, projects)(task.assignee)
    val running = task.status == "running"
    val asks = if (running) inbox.actions.filter { Roster.agentOfCaller(it["by"].string ?: "") == task.assignee && (it["expires"].long ?: Long.MAX_VALUE) > System.currentTimeMillis() } else emptyList()
    val proof = remember(trail, task.status, task.gates) { Steps.proofOf(task.status, task.gates, trail.entries) }
    val sideBySide = wide && roomy && detailsShown
    // (Once it has ended, its proof's summary leads the details beside the thread, and the thread's line has no answers: the
    // one in the ink is the summary's.)
    val summarised = sideBySide && trailRead && (task.status == "done" || task.status == "failed")
    val ships by app.ships.tasks.collectAsState()
    val held = task.id in ships
    val details: @Composable () -> Unit = {
        Details(
            task, name, proof, changes, prices, agent,
            dependents = table.tasks.filter { task.id in it.dependsOn },
            direct = snapshot.rooms.any { it.direct && it.members == listOf(task.assignee) },
            summarised = summarised,
            held = held,
            // (The line's other answers, while it has none: Resume, or Give again….)
            rest = if (summarised) ProofSummary.restAnswers(task, held) else emptyList(),
            resume = { answer("resume") },
            again = { giving = true },
            go = { nav.go(it) },
        )
    }

    Row(Modifier.fillMaxSize()) {
        Column(Modifier.weight(1f).fillMaxHeight().imePadding()) {
            ThreadHead(task, name, project, agent?.avatar, wide, back = { nav.back() }, showBack = !wide || nav.depth > 1, detailsOn = sideBySide, details = {
                if (wide && roomy) detailsShown = !detailsShown else sheet = true
            }, openAgent = { nav.go(Nav.agent(task.assignee)) })
            Box(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.TopCenter) {
                LazyColumn(Modifier.fillMaxSize(), state = list, contentPadding = PaddingValues(horizontal = Space.margin, vertical = Space.s3), verticalArrangement = Arrangement.spacedBy(Space.s3)) {
                    part("dispatch") { Dispatch(task, TaskWords.dispatch(task, name, node, proposer, nameOf)) }
                    part("brief") { Brief(task.goal) }
                    facts(task, table.tasks).takeIf { it.isNotEmpty() }?.let { f -> part("facts") { Text(f, style = Type.meta, color = MaterialTheme.colorScheme.onSurfaceVariant) } }
                    problem?.let { p -> part("problem") { Problem(p) } }
                    part("work") { WorkDone(task, name, trail.entries, trailRead, table.tasks) }
                    // (One answer in the ink on the page, as the web's onePrimary: of the decisions it holds, the first; the
                    // rest outlined, the next taking the ink as the first is answered and goes.)
                    itemsIndexed(asks, key = { _, a -> "a:${a["id"].string}" }) { i, a ->
                        Box(Modifier.reading(Space.reading - Space.margin * 2).clip(MaterialTheme.shapes.large).border(BorderStroke(1.dp, LocalBrand.current.needs.copy(alpha = 0.45f)), MaterialTheme.shapes.large)) {
                            AskItem(a, null, name, decide = { approve -> scope.launch { runCatching { app.decide(a, approve) } } }, more = { nav.go("inbox") }, lead = i == 0)
                        }
                    }
                    part("asks") { InPlace(app, task, TaskWords.ask(task, name, node, proposer, nameOf), AppAsk.of(task, nameOf)?.line, answer = ::answer, give = { giving = true }, lead = asks.isEmpty()) }
                    // (An agent's bare "Verified." would say the verdict twice beside its proof, in its own voice: left out.)
                    TaskWords.saidBesideProof(TaskWords.end(task)?.said)?.let { said -> part("said") { Said(task, name, agent?.avatar, said) } }
                    if (task.status == "done" || task.status == "failed") part("proof") {
                        ProofStrip(
                            task = task,
                            proof = proof,
                            changes = changes,
                            held = held,
                            onOpen = { if (wide && roomy) detailsShown = true else proofSheet = true },
                            ship = { shipping = true },
                            again = { giving = true },
                            resume = { answer("resume") },
                            lead = asks.isEmpty(),
                            showActions = !summarised,
                            // When shipped, the ReceiptCard directly below carries Open pull request / Open its branch.
                            showShippedLink = task.shipped == null,
                        )
                    }
                    // Shipped: one calm receipt card saying what went where, whose work, its proof, cost and link.
                    Receipts.shipReceipt(task, name, prices)?.let { receipt ->
                        part("receipt") { ReceiptCard(receipt) }
                    }
                    items(conversation(room, task), key = { "m:${it["id"].string ?: it["createdAt"].long}" }) { m -> ThreadPart { Message(m, snapshot.agents) } }
                    part("end") { Spacer(Modifier.size(Space.s2)) }
                }
            }
            if (running) LiveLine(trail.entries, stop = { answer("stop") })
            trouble?.let { Unsent(it) }
            // While it runs: Steer this task (it's told at its next safe point, and its proof is judged against your steer
            // too), or Queue for after it (a task given to the same agent once this one ends). Otherwise a word to its room.
            val running = task.status == "running"
            val one = Once.at("task ${task.id}")
            // (Sent whether or not the page is left meanwhile. One whose answer was lost, with these very words, goes where it
            // went first: a steer that landed, sent as a message once its task had ended, was said twice.)
            fun deliver(words: String, path: String, body: Json.Obj, done: (String?) -> Unit) {
                val c = app.client ?: return done("This ${ThisDevice.kind} isn't paired.")
                app.launch {
                    try {
                        val again = one.lostWith(words)
                        val went = again?.path ?: path
                        c.once(one, went, again?.body ?: body)
                        done(null)
                        if (went == "/api/team/tasks") return@launch app.refresh()
                        room = c.post("/api/team/room", Json.obj("id" to task.room))
                        list.toEnd()
                    } catch (e: NodeError) {
                        // (Its own words: it has ended, or has been steered as many times as one task takes.)
                        done(e.message ?: "It wasn't sent.")
                    }
                }
            }
            MessageDock(
                placeholder = if (running) "Steer this task…" else "Tell $name…",
                key = "task:${task.id}",
                hint = when (task.status) { "running" -> "Steered, $name is told at its next safe point" + if (task.fromApp) ". Queued for after it, your task becomes the app's work: it gets none of your keys, and its goal is read as the app's words" else ""; "queued" -> "$name answers before starting on it"; else -> null },
                also = if (running) "Queue for after it" to { words: String, done: (String?) -> Unit ->
                    deliver(words, "/api/team/tasks", Json.obj("room" to task.room, "assignee" to task.assignee, "title" to words.lineSequence().first().take(200), "goal" to words, "dependsOn" to listOf(task.id)), done)
                } else null,
                edited = one::edited,
            ) { words, done ->
                if (running) deliver(words, "/api/team/steer", Json.obj("task" to task.id, "text" to words), done)
                else deliver(words, "/api/team/messages", Json.obj("room" to task.room, "text" to words), done)
            }
        }
        if (sideBySide) {
            Column(Modifier.width(Space.details).fillMaxHeight().padding(top = Space.s3, end = Space.s3, bottom = Space.s3)) {
                Column(Modifier.fillMaxWidth().clip(MaterialTheme.shapes.large).border(BorderStroke(1.dp, LocalBrand.current.line), MaterialTheme.shapes.large).background(LocalBrand.current.raised).verticalScroll(rememberScrollState())) {
                    if (summarised) {
                        ProofSummaryBeside(
                            task = task,
                            proof = proof,
                            changes = changes,
                            held = held,
                            prices = prices,
                            where = vmNodeName(app, agent?.workspace),
                            ship = { shipping = true },
                            again = { giving = true },
                            resume = { answer("resume") },
                            approve = { answer("approve") },
                        )
                        Hairline()
                    }
                    details()
                }
            }
        }
    }
    if (sheet) {
        ModalBottomSheet(onDismissRequest = { sheet = false }, sheetState = rememberFullSheet(), containerColor = MaterialTheme.colorScheme.surface) {
            Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).navigationBarsPadding().padding(bottom = Space.s4)) {
                Text("The task's details", style = Type.title, modifier = Modifier.padding(horizontal = Space.margin, vertical = Space.s2).semantics { heading() })
                details()
            }
        }
    }
    if (proofSheet) {
        ProofSummarySheet(
            task = task,
            proof = proof,
            changes = changes,
            held = held,
            prices = prices,
            where = vmNodeName(app, agent?.workspace),
            ship = { shipping = true },
            again = { giving = true },
            resume = { answer("resume") },
            approve = { answer("approve") },
            onDismiss = { proofSheet = false },
        )
    }
    reviewing?.let { yes -> AppAskSheet(app, task, yes, close = { reviewing = null }) }
    // (A connected app's work you never approved: given again, it is approved, so the whole of what it asks comes first.)
    if (giving) {
        // (Which, as it opens: once given, the task is approved, and it isn't asked over.)
        val whole = remember { AppAsk.whole(task, "again", nameOf) != null }
        val opened = { newId: String -> giving = false; nav.replace(Nav.task(newId)) }
        if (whole) AppAskSheet(app, task, "again", close = { giving = false }, given = opened) else GiveAgainDialog(app, task, opened) { giving = false }
    }
    if (shipping) ShipDialog(app, Json.obj("id" to task.id, "title" to task.title, "changes" to task.changes?.let { Json.obj("files" to it.files) })) { shipping = false }
}

/** A part of the thread, as wide as it is read, what it holds under one another. */
private fun LazyListScope.part(key: String, content: @Composable () -> Unit) = item(key = key) { ThreadPart(content) }

@Composable
internal fun ThreadPart(content: @Composable () -> Unit) = Column(Modifier.reading(Space.reading - Space.margin * 2)) { content() }

// ---- its head ----------------------------------------------------------------------------------------------------------

/**
 * The thread's head: back, what it is (its title; under it its project and its agent, or on a wide screen the crumb
 * "project / title"), its details, and its agent's mark (moving while it works: the mark in focus), which opens its page.
 */
@Composable
private fun ThreadHead(task: TeamTask, name: String, project: Work.Project, avatar: Json?, wide: Boolean, back: () -> Unit, showBack: Boolean, detailsOn: Boolean, details: () -> Unit, openAgent: () -> Unit) {
    val working = task.status == "running"
    Column {
        Row(Modifier.fillMaxWidth().padding(start = Space.s1, end = Space.s2, top = Space.s1, bottom = Space.s1), verticalAlignment = Alignment.CenterVertically) {
            if (showBack) IconButton(onClick = back) { Icon(BackIcon, contentDescription = "Back") } else Spacer(Modifier.width(Space.s3))
            Column(Modifier.weight(1f).semantics(mergeDescendants = true) { heading() }) {
                if (wide) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        ProjectBadge(project)
                        Text(project.name, style = Type.meta, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1)
                        Text("/", style = Type.meta, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        Text(task.title, style = Type.title, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                } else {
                    Text(task.title, style = Type.title, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Text("${project.name} · $name", style = Type.meta, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
            IconButton(onClick = details, modifier = Modifier.semantics { contentDescription = if (detailsOn) "Hide the details" else "The task's details"; stateDescription = if (detailsOn) "shown" else "hidden" }) {
                Icon(PanelIcon, null, tint = if (detailsOn) MaterialTheme.colorScheme.onSurface else MaterialTheme.colorScheme.onSurfaceVariant)
            }
            Box(
                Modifier.size(Space.touch).clip(CircleShape).clickable(onClick = openAgent).semantics { role = Role.Button; contentDescription = "$name${if (working) ", working" else ""}: its page" },
                contentAlignment = Alignment.Center,
            ) {
                // (Its agent's mark, in focus here: it moves while the task does, and arrives once as it ends.)
                AgentMarkView(task.assignee, avatar, 28.dp, state = markStateOf(task.status))
            }
        }
        Hairline()
    }
}

// ---- the thread ----------------------------------------------------------------------------------------------------------

/** When something in a thread happened, as the thread says it: "just now" for the last minute, and for a moment a few
 * seconds ahead (a node's clock can be ahead of this phone's), as Home and the agents say it; Android's own words
 * ("3 minutes ago") after that. */
internal fun threadAgo(at: Long, now: Long = System.currentTimeMillis()): CharSequence =
    if (now - at < 60_000) "just now" else android.text.format.DateUtils.getRelativeTimeSpanString(at, now, android.text.format.DateUtils.MINUTE_IN_MILLIS)

/** A time's words as they stand in a line of others: whole on one line, never "3" at its end and "minutes ago" on the next. */
internal fun unbroken(words: CharSequence): String = words.toString().replace(' ', '\u00a0')

@Composable
private fun Dispatch(task: TeamTask, words: String) {
    val ago = unbroken(threadAgo(task.createdAt))
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
        // (A connected app's, whoever passed it on: never beside your agent's mark.)
        if (task.app == null && (task.givenBy == "primary" || task.proposedBy == "primary")) PrimaryMark(18.dp)
        else Icon(if (task.app != null) PlugIcon else LayersIcon, null, Modifier.size(16.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
        Text(
            buildAnnotatedString {
                append(words)
                append("  ")
                withStyle(SpanStyle(color = MaterialTheme.colorScheme.onSurfaceVariant)) { append(ago) }
            },
            style = Type.meta,
        )
    }
}

/** The brief, as it was given: its own surface, the words as they were written. */
@Composable
private fun Brief(goal: String) {
    val brand = LocalBrand.current
    Text(
        goal.ifBlank { "(Its brief isn't kept on this ${ThisDevice.kind}.)" },
        style = Type.body,
        modifier = Modifier
            .fillMaxWidth()
            .clip(MaterialTheme.shapes.large)
            .border(BorderStroke(1.dp, brand.line), MaterialTheme.shapes.large)
            .background(brand.raised)
            .padding(horizontal = Space.s4, vertical = Space.s3)
            .semantics { contentDescription = "The brief: $goal" },
    )
}

/** What else is so of it, in a line: sensitive mode, your stepping in, an outcome's step, a fix, where it began, and what
 * waits on it. */
private fun facts(task: TeamTask, all: List<TeamTask>): String {
    val dependents = all.filter { task.id in it.dependsOn }
    return listOfNotNull(
        task.models.takeIf { it.isNotEmpty() }?.let { "Sensitive mode: on ${it.joinToString(", ")} alone" },
        TaskWords.stepped(task),
        task.outcome?.let { "A step of an outcome ${Primary.name} owns" },
        task.fix?.let { "It fixes pull request ${it.pr?.let { pr -> "#$pr" } ?: it.branch}" },
        task.from?.let { "Started where step ${it.step} of another task left its files" },
        dependents.takeIf { it.isNotEmpty() }?.let { d -> "${d.joinToString(", ") { "“${it.title}”" }} ${if (d.size == 1) "waits" else "wait"} on it." },
    ).joinToString(" · ")
}

/**
 * Its agent's work, folded: while it works, who and since when, then its steps as they come; once it has ended, one line
 * ("Ada worked for 6m 12s · ran 14 commands ›") that opens to the steps. Queued: what it waits for.
 */
@Composable
private fun WorkDone(task: TeamTask, name: String, entries: List<TrailEntry>, read: Boolean, all: List<TeamTask>) {
    val groups = remember(entries) { Steps.groups(entries) }
    val summary = remember(entries, task.record) { Steps.summary(entries, task.record) }
    var open by rememberSaveable(task.id) { mutableStateOf(false) }
    val quiet = MaterialTheme.colorScheme.onSurfaceVariant
    Column(verticalArrangement = Arrangement.spacedBy(Space.s1)) {
        when {
            !read -> Text("Reading what $name did…", style = Type.meta, color = quiet)
            groups.isNotEmpty() && task.status == "running" -> {
                val span = Work.shortSpan(System.currentTimeMillis() - task.createdAt)
                Text(buildAnnotatedString { withStyle(SpanStyle(fontWeight = FontWeight.SemiBold)) { append(name) }; append(if (span == "now") " · just started" else " · working for $span") }, style = Type.body)
                for (g in groups) StepLine(g)
            }
            groups.isNotEmpty() -> {
                val words = Steps.summaryWords(summary)
                Row(
                    Modifier
                        .fillMaxWidth()
                        .clip(MaterialTheme.shapes.small)
                        .clickable { open = !open }
                        .semantics(mergeDescendants = true) { role = Role.Button; stateDescription = if (open) "shown" else "folded" }
                        .heightIn(min = Space.touch),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(Space.s1),
                ) {
                    Icon(ChevronIcon, null, Modifier.size(16.dp).rotate(if (open) 90f else 0f), tint = quiet)
                    Text(
                        buildAnnotatedString {
                            append(TaskWords.worked(name, summary.ms))
                            if (words.isNotEmpty()) withStyle(SpanStyle(color = quiet)) { append(" · $words") }
                        },
                        style = Type.body,
                    )
                }
                if (open) for (g in groups) StepLine(g)
            }
            task.status == "running" -> Text("$name is starting on it", style = Type.body)
            task.status == "queued" -> Text(waitsFor(task, name, all), style = Type.body, color = quiet)
        }
    }
}

/** What a queued task waits for: the tasks it depends on that aren't done and verified yet, or its agent's turn. */
private fun waitsFor(task: TeamTask, name: String, all: List<TeamTask>): String {
    val waits = task.dependsOn.mapNotNull { id -> all.firstOrNull { it.id == id } }.filter { !(it.status == "done" && it.verified) }
    return if (waits.isEmpty()) "Queued: $name starts on it next."
    else "Queued: it starts once ${waits.joinToString(" and ") { "“${it.title}”" }} ${if (waits.size == 1) "is" else "are"} done and verified."
}

/** A step's icon, by what it was and how it went. */
private fun stepIcon(g: Steps.Group): ImageVector = when (g.kind) {
    Steps.Kind.GATE -> if (g.tone == Steps.Tone.OK) CheckIcon else CrossIcon
    Steps.Kind.REVIEW -> ReviewIcon
    Steps.Kind.NOTE -> if (g.tone == Steps.Tone.WARN) AlertIcon else InfoIcon
    Steps.Kind.PLAN -> PlanIcon
    Steps.Kind.EDIT -> EditIcon
    Steps.Kind.READ -> FileIcon
    Steps.Kind.SUBMITTED -> ShieldIcon
    Steps.Kind.RUN -> TerminalIcon
}

/** A folded group of steps: its line, and what is in it a tap away (a plan's, a gate's or the review's lines, or more
 * than one command or file). */
@Composable
private fun StepLine(g: Steps.Group) {
    val brand = LocalBrand.current
    val tone = when (g.tone) { Steps.Tone.OK -> brand.done; Steps.Tone.FAILED -> brand.failed; Steps.Tone.WARN -> brand.needs; Steps.Tone.NEUTRAL -> MaterialTheme.colorScheme.onSurfaceVariant }
    val opens = g.items.size > 1 || (g.items.isNotEmpty() && (g.kind == Steps.Kind.PLAN || g.kind == Steps.Kind.REVIEW || g.kind == Steps.Kind.GATE))
    var open by rememberSaveable("step:${g.from}") { mutableStateOf(false) }
    Column {
        Row(
            Modifier
                .fillMaxWidth()
                .then(if (opens) Modifier.clip(MaterialTheme.shapes.small).clickable { open = !open }.semantics(mergeDescendants = true) { role = Role.Button; stateDescription = if (open) "shown" else "folded" } else Modifier)
                .heightIn(min = 32.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(Space.s2),
        ) {
            Icon(stepIcon(g), null, Modifier.size(15.dp), tint = tone)
            Text(g.text, style = Type.meta.copy(fontSize = Type.body.fontSize), color = MaterialTheme.colorScheme.onSurface, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
        }
        if (open) {
            Column(Modifier.padding(start = 23.dp, bottom = Space.s1), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                for (item in g.items) {
                    Text(
                        buildAnnotatedString {
                            append(item.text)
                            if (item.exit != null && item.exit != 0) withStyle(SpanStyle(color = brand.failed)) { append("  exit ${item.exit}") }
                        },
                        style = if (g.kind == Steps.Kind.PLAN || g.kind == Steps.Kind.REVIEW) Type.meta else Type.mono,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        }
    }
}

/** What only you can move on in place: a proposal to approve, work cut short to resume, stopped work, queued work. [line]: a
 * connected app's, before what is said of its ask. [lead]: whether its first answer may take the ink (not where an ask above
 * holds it). */
@Composable
private fun InPlace(app: AppModel, task: TeamTask, ask: String, line: String?, answer: (String) -> Unit, give: () -> Unit, lead: Boolean = true) {
    val brand = LocalBrand.current
    @Composable
    fun callout(text: String, tone: Color, line: String? = null, actions: @Composable () -> Unit) {
        Column(
            Modifier.fillMaxWidth().clip(MaterialTheme.shapes.large).border(BorderStroke(1.dp, tone.copy(alpha = 0.45f)), MaterialTheme.shapes.large).background(tone.copy(alpha = 0.05f)).padding(Space.s4),
            verticalArrangement = Arrangement.spacedBy(Space.s3),
        ) {
            if (line != null) AppSays(line, text) else Text(text, style = Type.body)
            FlowRow(horizontalArrangement = Arrangement.spacedBy(Space.s2)) { actions() }
        }
    }
    when (task.status) {
        "proposed" -> callout(ask, brand.needs, line) {
            ActionButton(AppAsk.yesLabel(task, "approve"), { answer("approve") }, primary = lead)
            ActionButton("Decline", { answer("stop") }, primary = false)
        }
        "interrupted" -> callout("The node was cut off while this ran. Look at what it did, then resume it, or give it again.", brand.needs) {
            ActionButton(AppAsk.yesLabel(task, "resume"), { answer("resume") }, primary = lead)
            ActionButton("Give again…", give, primary = false)
        }
        "stopped" -> callout("Stopped before it was done.", MaterialTheme.colorScheme.onSurfaceVariant) {
            ActionButton(AppAsk.yesLabel(task, "resume"), { answer("resume") }, primary = false)
            ActionButton("Give again…", give, primary = false)
        }
        "queued" -> ActionButton("Stop it", { answer("stop") }, primary = false, icon = StopIcon)
    }
}

/**
 * What the agent said of its work (DESIGN.md "The result headline", core/ResultWords.kt): its first sentence as a calm
 * 18 sp headline, its second sentence a muted detail line, and the rest folded behind More; as plain Markdown where it
 * opens with no sentence to lead with.
 */
@Composable
private fun Said(task: TeamTask, name: String, avatar: Json?, said: String) {
    val brand = LocalBrand.current
    val result = remember(said) { ResultWords.of(said) }
    var expanded by rememberSaveable(task.id) { mutableStateOf(false) }
    Column(verticalArrangement = Arrangement.spacedBy(Space.s1), modifier = Modifier.semantics(mergeDescendants = false) { contentDescription = "What $name said" }) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            AgentMarkView(task.assignee, avatar, 16.dp)
            Text(buildAnnotatedString { withStyle(SpanStyle(fontWeight = FontWeight.SemiBold)) { append(name) }; append(" said") }, style = Type.meta)
        }
        val headline = result.headline
        if (headline == null) {
            Markdown(said)
        } else {
            Text(
                headline,
                style = Type.title.copy(fontSize = 18.sp, lineHeight = 24.sp, fontWeight = FontWeight.SemiBold, letterSpacing = (-0.22).sp),
                color = brand.ink,
                modifier = Modifier.padding(top = 2.dp),
            )
            result.detail?.let { detail ->
                Text(detail, style = Type.body, color = brand.quiet)
            }
            result.rest?.let { rest ->
                Row(
                    Modifier
                        .heightIn(min = 44.dp)
                        .clickable { expanded = !expanded }
                        .semantics(mergeDescendants = true) {
                            role = Role.Button
                            stateDescription = if (expanded) "Expanded" else "Collapsed"
                        },
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Text("More", style = Type.meta, color = brand.quiet)
                    Icon(ChevronIcon, null, Modifier.size(14.dp).rotate(if (expanded) 90f else 0f), tint = brand.quiet)
                }
                if (expanded) Markdown(rest)
            }
        }
    }
}

/** The state a task's agent's mark shows in its thread, by how the task stands. */
private fun markStateOf(status: String): AgentMark.State = when (status) {
    "running" -> AgentMark.State.WORKING
    "proposed", "interrupted" -> AgentMark.State.NEEDS
    "queued" -> AgentMark.State.QUEUED
    "stopped" -> AgentMark.State.PAUSED
    "done" -> AgentMark.State.DONE
    "failed" -> AgentMark.State.FAILED
    else -> AgentMark.State.IDLE
}

/** A step's clock while it runs: "0:42", "12:05". */
private fun clock(ms: Long): String {
    val seconds = maxOf(0L, ms / 1000)
    return "${seconds / 60}:${(seconds % 60).toString().padStart(2, '0')}"
}

/**
 * A gate as its latest round left it: its state's mark, its command, and how it ended (exit, time, its first words).
 * [stacked]: how it ended on a line of its own under its command (the Verified card's, where the command needs the room);
 * else at its end, short ([end]: the details card's words for it).
 */
@Composable
private fun GateLine(gate: Steps.GateRow, stacked: Boolean = false, end: String? = null) {
    val brand = LocalBrand.current
    val (icon, tone) = when (gate.state) {
        Steps.GateState.PASSED -> CheckIcon to brand.done
        Steps.GateState.FAILED -> CrossIcon to brand.failed
        Steps.GateState.RUNNING -> PlayIcon to brand.working
        Steps.GateState.WAITING -> ClockIcon to MaterialTheme.colorScheme.onSurfaceVariant
    }
    // Its exit and time whole (never "0:00"), how it stood before the work, then its first words.
    val how = end ?: if (gate.exit != null) listOfNotNull("exit ${gate.exit}", gate.ms?.let(TaskWords::took), TaskWords.before(gate.before, gate.exit), gate.said.takeIf { it.isNotEmpty() }).joinToString(" · ") else "not run"
    if (stacked) {
        Row(horizontalArrangement = Arrangement.spacedBy(Space.s2), modifier = Modifier.semantics(mergeDescendants = true) { stateDescription = gate.state.wire }) {
            Icon(icon, null, Modifier.padding(top = 2.dp).size(14.dp), tint = tone)
            Column(verticalArrangement = Arrangement.spacedBy(1.dp)) {
                Text(gate.command, style = Type.mono, maxLines = 2, overflow = TextOverflow.Ellipsis)
                Text(how, style = Type.small, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 2, overflow = TextOverflow.Ellipsis)
            }
        }
        return
    }
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s2), modifier = Modifier.semantics(mergeDescendants = true) { stateDescription = gate.state.wire }) {
        Icon(icon, null, Modifier.size(14.dp), tint = tone)
        Text(gate.command, style = Type.mono, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
        Text(how, style = Type.small, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.widthIn(max = 160.dp))
    }
}

/** What was said in the task's conversation from when it was given until the next task given there (not the system's). */
private fun conversation(room: Json?, task: TeamTask): List<Json> {
    room ?: return emptyList()
    val next = room["tasks"].list.filter { it["id"].string != task.id && (it["createdAt"].long ?: 0) > task.createdAt }.minOfOrNull { it["createdAt"].long ?: Long.MAX_VALUE } ?: Long.MAX_VALUE
    return room["messages"].list.filter { (it["createdAt"].long ?: 0) >= task.createdAt && (it["createdAt"].long ?: 0) < next && it["speaker"].string != "system" }
}

@Composable
private fun Message(m: Json, agents: List<sh.invincible.bot.core.Agent>) {
    val owner = m["speaker"].string == "owner"
    val speaker = Speaker.of(m, agents)
    val ago = unbroken(threadAgo(m["createdAt"].long ?: 0))
    Column(
        Modifier.fillMaxWidth().then(if (owner) Modifier.clip(MaterialTheme.shapes.large).background(LocalBrand.current.raised).padding(Space.s3) else Modifier),
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        Text(buildAnnotatedString { withStyle(SpanStyle(fontWeight = FontWeight.SemiBold)) { append(speaker) }; withStyle(SpanStyle(color = MaterialTheme.colorScheme.onSurfaceVariant)) { append("  $ago") } }, style = Type.meta)
        if (owner) Text(m["text"].string ?: "", style = Type.body) else Markdown(m["text"].string ?: "")
    }
}

/** The one live line while it works: what it runs now, and since when; Stop. */
@Composable
private fun LiveLine(entries: List<TrailEntry>, stop: () -> Unit) {
    val step = Steps.liveStep(entries) ?: return
    val brand = LocalBrand.current
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(step.since) {
        while (true) {
            now = System.currentTimeMillis()
            delay(1000 - now % 1000)
        }
    }
    Row(
        Modifier.reading().padding(start = Space.margin, end = Space.s2).heightIn(min = Space.touch).semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(Space.s2),
    ) {
        Dot(brand.working)
        Text(
            buildAnnotatedString {
                if (step.command) {
                    append("Running ")
                    withStyle(Type.monoInline) { append(step.text) }
                } else append(step.text)
            },
            style = Type.meta.copy(fontSize = Type.body.fontSize),
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        Text(clock(now - step.since), style = Type.meta, color = MaterialTheme.colorScheme.onSurfaceVariant)
        TextButton(onClick = stop) { Text("Stop") }
    }
}

// ---- its details -----------------------------------------------------------------------------------------------------------

/**
 * The details: the agent's VM (Peek, Terminal), where its work began, its changes, its gates as they run, the reviewer,
 * its cost against its budget, and what waits on it. Beside the thread on a wide screen; a sheet on a phone. Under its
 * proof's summary ([summarised]) they say none of what that says: each thing once.
 */
@Composable
internal fun Details(task: TeamTask, name: String, proof: Steps.Proof, changes: Json?, prices: Map<String, sh.invincible.bot.core.Price>?, agent: sh.invincible.bot.core.Agent?, dependents: List<TeamTask>, direct: Boolean, summarised: Boolean, held: Boolean, rest: List<ProofSummary.Next>, resume: () -> Unit, again: () -> Unit, go: (String) -> Unit) {
    val quiet = MaterialTheme.colorScheme.onSurfaceVariant
    val brand = LocalBrand.current
    val vm = agent?.workspace
    val files = changes?.get("files")?.list?.size ?: task.changes?.files
    val added = changes?.get("files")?.list?.sumOf { it["added"].int ?: 0 }
    val removed = changes?.get("files")?.list?.sumOf { it["removed"].int ?: 0 }
    val reviewer = mapOf("passed" to "passed it", "sent back" to "sent it back", "reading" to "is reading it", "waits" to "waits for the gates", "none" to "not reached")[proof.reviewer] ?: proof.reviewer
    val says = ProofSummary.detailsSay(task, summarised, offered = !held)
    val shipWords = when {
        task.shipped != null -> if (!task.shipped.pull) "Sent: its branch" else task.shipped.pr?.let { "Pull request #$it" } ?: "Shipped"
        task.status == "done" && task.verified && task.changes != null && task.fix == null -> "Ready to ship"
        task.fix != null -> "Onto ${task.fix.branch} when verified"
        task.changes != null || agent?.repository != null -> "Ship it when verified"
        else -> "Nothing to ship: no repository"
    }
    @Composable
    fun row(icon: ImageVector, value: @Composable () -> Unit, end: (@Composable () -> Unit)? = null) {
        Row(Modifier.fillMaxWidth().heightIn(min = 40.dp).padding(horizontal = Space.s4), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s3)) {
            Icon(icon, null, Modifier.size(16.dp), tint = quiet)
            Box(Modifier.weight(1f)) { value() }
            end?.invoke()
        }
    }
    // (A line each: side by side in 320 dp, "Gates · 0 of 1 passed" ran into "Reviewer waits for the gates".)
    @Composable
    fun label(first: String, second: String) {
        Column(Modifier.fillMaxWidth().padding(horizontal = Space.s4).padding(top = Space.s3, bottom = Space.s1).semantics(mergeDescendants = true) { heading() }) {
            Text(first, style = Type.section, color = quiet)
            Text(second, style = Type.section, color = quiet)
        }
    }
    Column(Modifier.fillMaxWidth().padding(vertical = Space.s2)) {
        val sandbox = vm?.get("id")?.string
        // (At the largest text its answers are under it, as the iPad's are: beside it, they broke its words.)
        val stacked = LocalDensity.current.fontScale >= STACKED
        val looks: (@Composable () -> Unit)? = vm?.let {
            {
                Row {
                    TextButton(onClick = { go("desktop:${task.assignee}") }) { Text("Peek") }
                    if (sandbox != null) TextButton(onClick = { go("terminal:$sandbox:${task.assignee}") }) { Text("Terminal") }
                }
            }
        }
        row(MonitorIcon, { Text(if (vm != null) "$name's VM" else "$name has no VM yet", style = Type.meta.copy(fontSize = Type.body.fontSize), color = if (vm != null) MaterialTheme.colorScheme.onSurface else quiet) }, looks.takeIf { !stacked })
        if (stacked && looks != null) Box(Modifier.padding(start = 32.dp)) { looks() }
        row(CodeIcon, {
            Text(
                task.fix?.branch ?: task.changes?.base?.let { "from ${it.take(10)}" } ?: if (agent?.repository != null) "its repository, as fetched" else "no repository",
                style = if (task.fix != null || task.changes?.base != null) Type.mono else Type.meta.copy(fontSize = Type.body.fontSize),
                color = if (task.fix != null || task.changes?.base != null) MaterialTheme.colorScheme.onSurface else quiet,
            )
        }, task.from?.let { { Text("step ${it.step}", style = Type.small, color = quiet) } })
        row(FileIcon, {
            Text(
                if (files != null) "Changes · $files file${if (files == 1) "" else "s"}" else if (task.status == "running") "Changes as it works" else "No changes kept",
                style = Type.meta.copy(fontSize = Type.body.fontSize),
                color = if (files != null) MaterialTheme.colorScheme.onSurface else quiet,
            )
        }, if (added != null && removed != null && (files ?: 0) > 0) ({
            Text(buildAnnotatedString { withStyle(SpanStyle(color = brand.done)) { append("+$added") }; append(" "); withStyle(SpanStyle(color = brand.failed)) { append("−$removed") } }, style = Type.meta)
        }) else null)
        if (!summarised) {
            Hairline(Modifier.padding(top = Space.s1))
            label(if (proof.gates.isNotEmpty()) "Gates · ${proof.passed} of ${proof.gates.size} passed" else "No gates", "Reviewer $reviewer")
            for (gate in proof.gates) {
                // (While it works, a gate not run yet is next; after, it was not run.)
                val end = when (gate.state) {
                    Steps.GateState.RUNNING -> "running"
                    Steps.GateState.WAITING -> if (task.status == "running") "next" else "not run"
                    else -> gate.ms?.let(TaskWords::took) ?: "exit ${gate.exit}"
                }
                Box(Modifier.padding(horizontal = Space.s4, vertical = 4.dp)) { GateLine(gate, end = end) }
            }
            if (proof.gates.isEmpty()) Text("No commands were given to prove it: the independent reviewer decides alone.", style = Type.meta, color = quiet, modifier = Modifier.padding(horizontal = Space.s4))
        }
        if (says.cost || says.ship || dependents.isNotEmpty()) Hairline(Modifier.padding(top = Space.s3, bottom = if (says.cost) 0.dp else Space.s1))
        if (says.cost) Row(
            Modifier.fillMaxWidth().padding(horizontal = Space.s4).padding(top = Space.s3, bottom = Space.s1).semantics(mergeDescendants = true) { heading() },
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text("THIS TASK", style = Type.eyebrow, color = quiet)
            Text(if (prices != null || task.record == null) Steps.costWords(task.budgetUsd, task.record, prices ?: emptyMap()).ifEmpty { "no budget" } else "", style = Type.meta, color = quiet)
        }
        for (d in dependents) row(LayersIcon, { Text("“${d.title}” waits on it", style = Type.meta, maxLines = 1, overflow = TextOverflow.Ellipsis) }) { Text(d.status, style = Type.small, color = quiet) }
        if (says.ship) row(ExternalIcon, { Text(shipWords, style = Type.meta.copy(fontSize = Type.body.fontSize)) })
        if (direct) TextButton(onClick = { go(Nav.agent(task.assignee)) }, modifier = Modifier.padding(horizontal = Space.s2)) { Text("$name's page") }
        // What else its summary's one button isn't, quietly, at the foot.
        for (other in rest) Box(Modifier.padding(horizontal = Space.s4, vertical = Space.s1)) {
            when (other) {
                ProofSummary.Next.RESUME -> ActionButton(AppAsk.yesLabel(task, "resume"), resume, primary = false)
                ProofSummary.Next.AGAIN -> ActionButton("Give again…", again, primary = false, icon = RetryIcon)
                else -> {}
            }
        }
    }
}

/** The same task given again (Give again…): what was asked, with what came of it last time; it opens the new one. */
@Composable
internal fun GiveAgainDialog(app: AppModel, task: TeamTask, opened: (String) -> Unit, done: () -> Unit) {
    val scope = rememberCoroutineScope()
    var said by remember { mutableStateOf<String?>(null) }
    var sending by remember { mutableStateOf(false) }
    val giving = Once.at("again ${task.id}")
    val body = remember(task) { TaskWords.giveAgain(task) }
    AlertDialog(
        onDismissRequest = done,
        title = { Text("Give it again?") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(Space.s2)) {
                // (Whose it is, before anything else of it: a connected app's stays the app's.)
                AppAsk.againWords(task)?.let { Text(it, style = Type.body, color = LocalBrand.current.needs) }
                Text("“${task.title}”, to the same agent, with the same gates.", style = Type.body)
                if (body["goal"].string != task.goal.split("\n\nLast time (")[0]) Text("It carries what came of it last time, so the next try starts from there.", style = Type.meta, color = MaterialTheme.colorScheme.onSurfaceVariant)
                said?.let { Text(it, style = Type.meta, color = LocalBrand.current.failed) }
            }
        },
        confirmButton = {
            TextButton(enabled = !sending, onClick = {
                sending = true
                scope.launch {
                    try {
                        val made = app.client?.once(giving, "/api/team/tasks", body as Json.Obj)
                        app.refresh()
                        made?.get("task")?.get("id")?.string?.let(opened) ?: done()
                    } catch (e: NodeError) {
                        said = e.message
                    } finally {
                        sending = false
                    }
                }
            }) { Text("Give it again") }
        },
        dismissButton = { TextButton(onClick = done) { Text("Cancel") } },
    )
}
