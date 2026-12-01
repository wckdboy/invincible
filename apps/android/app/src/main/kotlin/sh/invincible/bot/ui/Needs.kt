@file:OptIn(androidx.compose.material3.ExperimentalMaterial3Api::class, androidx.compose.material3.ExperimentalMaterial3ExpressiveApi::class)

package sh.invincible.bot.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Button
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.launch
import sh.invincible.bot.app.AppModel
import sh.invincible.bot.app.Inbox
import sh.invincible.bot.core.AppAsk
import sh.invincible.bot.core.Before
import sh.invincible.bot.core.Handed
import sh.invincible.bot.core.Json
import sh.invincible.bot.core.NodeError
import sh.invincible.bot.core.Receipts
import sh.invincible.bot.core.Roster
import sh.invincible.bot.core.SignInAsk
import sh.invincible.bot.core.TaskWords
import sh.invincible.bot.core.Work
import sh.invincible.bot.core.get
import sh.invincible.bot.core.long
import sh.invincible.bot.core.string
import sh.invincible.bot.core.Primary

/*
 * What needs you, decisions only (the iPhone's Decisions, I9): each with its one answer in place, the rest a long press
 * away (or a screen reader's actions), the whole of it a tap (its card or its sheet, over the page, or its task). Home
 * shows the first three and how many more; Needs you (the Inbox) shows every one, and the news beside them. What it
 * noticed (a notice, a fact about you) is news, not a decision: in the Inbox, counted nowhere. An answer is a grey pill,
 * never a filled button: a screen has one filled button at most, and Home has none. The web's views/needs.ts.
 */

/** One decision that waits on you: what leads it, who asks, what ([code]: its first part a name in mono, as a key's
 * is), its one answer in place (null: none you can give here), the rest, and what a tap on it opens. [chat]: the chat it
 * waits in (an agent's id, or your agent's handle), as the counts have it (Roster.homeRows, primaryNeeds); null where
 * its agent's chat says it as the task it is. */
internal class Decision(val key: String, val lead: Lead, val who: String, val what: String, val code: String? = null, val answer: Answer?, val rest: List<Answer>, val open: () -> Unit, val chat: String? = Primary.HANDLE)

/**
 * What needs you, decisions only, as the one count counts them (AppModel.needsYou): each approval once (an agent's under
 * its task's name), each task only you can move on, devices, keys, questions and asks to use a machine. Home shows the
 * first [limit] and "N more" ([openAll]: Needs you). [openTask] opens a task's thread, [watch] a machine it is using.
 * Needs you itself ([page]) shows every one, then the news (what was noticed for you, counted nowhere), each a row too,
 * and opens at once the approval its notification's Approve… asked to see (as the iPhone's Needs you does).
 */
@Composable
fun NeedsYou(app: AppModel, work: Work.Attended, limit: Int = 3, openTask: (String) -> Unit, openAll: () -> Unit, watch: (String) -> Unit, openConnectors: () -> Unit = {}, page: Boolean = false, chat: String? = null, flow: Boolean = false) {
    val inbox by app.inbox.collectAsState()
    val table by app.table.collectAsState()
    // (Each ask's service by its connector's own name, read once where one is named: AppModel.knowConnector.)
    val labels by app.connectorLabels.collectAsState()
    LaunchedEffect(inbox.actions) { for (id in inbox.actions.mapNotNull { it["connector"].string }.distinct()) app.knowConnector(id) }
    val count by app.needsYou.collectAsState()
    val fleet by app.fleet.collectAsState()
    val names = fleet?.names
    val brand = LocalBrand.current
    val scope = rememberCoroutineScope()
    var said by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf<Set<String>>(emptySet()) }
    // (What this phone may do on its node: a signed-in device's ask is this phone's to approve only if it holds it all.)
    val holds by app.scopes.collectAsState()
    var sheet by remember { mutableStateOf<Pair<String, @Composable () -> Unit>?>(null) }
    var confirming by remember { mutableStateOf<Json?>(null) }
    // A yes to a connected app's task, and which: the whole of what it asks, over the page, before it.
    var reviewing by remember { mutableStateOf<Pair<String, String>?>(null) }
    // A loop a webhook wakes, just added: its secret, said this once.
    var hook by remember { mutableStateOf<Pair<String, String>?>(null) }
    fun act(key: String, block: suspend () -> Unit) {
        busy = busy + key
        scope.launch {
            try {
                block()
                said = null
            } catch (e: NodeError) {
                said = e.message
            } finally {
                busy = busy - key
            }
        }
    }
    fun control(key: String, body: Json) = act(key) {
        app.client?.post("/api/team/control", body)
        app.refresh()
    }
    val asker = askerIn(table)
    val now = System.currentTimeMillis()
    // (An approval waits in the chat of the agent of yours that asked for it; one no agent of yours asked for, in your agent's.)
    val agents = table.snapshot?.agents?.map { it.id } ?: emptyList()
    fun chatOf(a: Json): String = Roster.chatOf(a["by"].string ?: "", agents)
    // (A connected app's, by the service's own name.)
    fun appAsk(a: Json): AppAsk.Said? = a["connector"].string.let { AppAsk.of(a, labels[it] ?: it ?: "") }
    fun card(a: Json) {
        val ask = appAsk(a)
        // (An app's card says the app before anything: no title over it.)
        sheet = (if (ask != null) "" else "${a["connector"].string}.${a["tool"].string}") to @Composable { Approval(a, asker(a["by"].string ?: ""), ask) { approve -> act("a:${a["id"].string}") { app.decide(a, approve) }; sheet = null } }
    }
    val nameOf = Roster.namesIn(table.snapshot)
    fun approval(a: Json, row: Work.Row?): Decision {
        val key = "a:${a["id"].string}"
        val ask = appAsk(a)
        val whole = AppAsk.wholeFirst(a)
        return Decision(
            key,
            if (ask != null) Lead.App else if (row != null) Lead.Agent(row) else Lead.Icon(ShieldIcon),
            ask?.line ?: if (row != null) "${row.agentName} · ${row.title}" else "${asker(a["by"].string ?: "")} asks",
            // (In plain words, "Post to Forge: “…”" (Asks.plain, the PWA's askPlain); the call itself, its class, connector,
            // tool and target, is in its whole card, behind More.)
            sh.invincible.bot.core.Asks.plain(a["connector"].string ?: "", a["tool"].string ?: "", a["args"], labels[a["connector"].string]),
            // A delete, and a connected app's, is answered only in its whole card; anything else asks once before it is sent.
            answer = Answer(if (whole) "Review…" else "Allow once") { if (whole) card(a) else confirming = a },
            rest = listOf(Answer("Deny", danger = true) { act(key) { app.decide(a, false) } }, Answer("More") { card(a) }),
            open = { card(a) },
            chat = chatOf(a),
        )
    }
    val waiting = inbox.actions
    val decisions = ArrayList<Decision>()
    val shown = HashSet<String>()
    for (row in work.needs) {
        if (row.word == "Allow?") {
            for (a in waiting.filter { Roster.agentOfCaller(it["by"].string ?: "") == row.agent }) {
                shown += a["id"].string ?: ""
                decisions += approval(a, row)
            }
            continue
        }
        val key = "t:${row.id}"
        val open = { openTask(row.id) }
        val task = table.tasks.firstOrNull { it.id == row.id }
        // (Another node's, handed over beyond your grant, is asked by its node; a connected app's, by the app.)
        val asked = TaskWords.asker(task, row.agentName, task?.let { Handed.node(it, names) }, nameOf)
        fun answer(action: String) {
            if (AppAsk.wholeFirst(task, action)) reviewing = row.id to action
            else control(key, task?.let { AppAsk.control(it, action) } ?: Json.obj("task" to row.id, "action" to action))
        }
        // (Its agent's chat says each of these as the task it is, its answer in place there.)
        decisions += when (row.word) {
            "Approve?" -> Decision(key, if (task?.app != null) Lead.App else Lead.Agent(row), asked, row.title, answer = Answer(AppAsk.yesLabel(task, "approve")) { answer("approve") }, rest = listOf(Answer("Decline", danger = true) { answer("stop") }), open = open, chat = null)
            "Interrupted" -> Decision(key, Lead.Agent(row), "${row.agentName} · interrupted", row.title, answer = Answer(AppAsk.yesLabel(task, "resume")) { answer("resume") }, rest = emptyList(), open = open, chat = null)
            "Agent paused" -> Decision(key, Lead.Agent(row), "${row.agentName} is paused", row.title, answer = Answer("Resume") { control(key, Json.obj("agent" to row.agent, "action" to "resume")) }, rest = emptyList(), open = open, chat = null)
            else -> Decision(key, Lead.Agent(row), row.agentName, row.title, answer = null, rest = emptyList(), open = open, chat = null)
        }
    }
    for (a in waiting.filter { (it["id"].string ?: "") !in shown }) decisions += approval(a, null)
    for (p in inbox.pairings) {
        val name = p["name"].string ?: "A device"
        val answer = { approve: Boolean -> act("p:${p["device"].string}") { app.answerPairing(p["invite"].string!!, p["device"].string!!, approve) }; sheet = null }
        // A device in the fleet already, by signing in (Easy Connect), asking for what a sign-in never grants by itself: said
        // as such, never "asks to join"; Approve only where this phone holds every scope it asks for (the node's rule).
        val w = SignInAsk.of(p, holds)
        if (w != null) {
            val open = { sheet = w.title to @Composable { SignedInAsk(p, w, answer) } }
            decisions += Decision("p:${p["invite"].string}:${p["device"].string}", Lead.Icon(ShieldIcon), w.line, w.asks, answer = Answer("Compare…", onClick = open), rest = emptyList(), open = open)
            continue
        }
        val compare = { sheet = "$name asks to join" to @Composable { Pairing(p, answer) } }
        decisions += Decision("p:${p["invite"].string}:${p["device"].string}", Lead.Icon(PlusIcon), if (p["kind"].string == "node") "A machine asks to join" else "A device asks to join", name, answer = Answer("Compare…", onClick = compare), rest = emptyList(), open = compare)
    }
    for (k in inbox.keys) {
        val add = {
            sheet = "A key for ${k["name"].string}" to @Composable {
                KeyAsked(k, asker(k["requestedBy"].string ?: ""), seal = { value -> act("k:${k["name"].string}") { app.sealKey(k["name"].string!!, value, k["provider"].string) }; sheet = null }, dismiss = { act("k:${k["name"].string}") { app.dismissKey(k["name"].string!!) }; sheet = null })
            }
        }
        decisions += Decision("k:${k["name"].string}", Lead.Icon(KeyIcon), "${asker(k["requestedBy"].string ?: "")} asks for a key", k["purpose"].string ?: "", code = k["name"].string, answer = Answer("Add…", onClick = add), rest = emptyList(), open = add)
    }
    for (q in inbox.questions.filter { (it["expires"].long ?: Long.MAX_VALUE) > now }) {
        val label = q["label"].string ?: q["server"].string ?: "A service"
        val answer = { sheet = "$label asks" to @Composable { Question(q) { accept, content -> act("q:${q["id"].string}") { app.answerQuestion(q["id"].string!!, accept, content) }; sheet = null } } }
        decisions += Decision("q:${q["id"].string}", Lead.Icon(PlugIcon), "$label asks", q["message"].string ?: "", answer = Answer("Answer…", onClick = answer), rest = emptyList(), open = answer)
    }
    for (s in inbox.screens) {
        val allowed = s["state"].string == "allowed"
        val name = s["nodeName"].string ?: "a Mac"
        val see = { sheet = name to @Composable { MacSession(s, answer = { allow -> act("s:${s["id"].string}") { app.decideScreen(s["id"].string!!, allow) }; sheet = null }, end = { act("s:${s["id"].string}") { app.endScreen(s["id"].string!!) }; sheet = null }, watch = { sheet = null; s["node"].string?.let(watch) }) } }
        decisions += Decision("s:${s["id"].string}", Lead.Icon(MonitorIcon), if (allowed) "${Primary.name} is using $name" else "${Primary.name} asks to use $name", s["why"].string ?: "", answer = Answer(if (allowed) "See it…" else "Answer…", onClick = see), rest = emptyList(), open = see)
    }
    // A loop it drafted and a connector asked for: decisions, as the web and the iPhone have them, each its card in a sheet.
    for (d in inbox.drafts) {
        val name = d["label"].string ?: d["name"].string ?: "a loop"
        val key = "d:${d["id"].string}"
        val review = {
            sheet = "A loop: $name" to @Composable {
                LoopDrafted(
                    d,
                    add = { act(key) { app.addLoop(d)?.let { hook = (d["name"].string ?: "") to it } }; sheet = null },
                    dismiss = { act(key) { app.dismissDraft(d["id"].string!!) }; sheet = null },
                )
            }
        }
        decisions += Decision(key, Lead.Icon(ClockIcon), "${Primary.name} drafted a loop", name, answer = Answer("Review…", onClick = review), rest = emptyList(), open = review)
    }
    for (c in inbox.connectors) {
        val name = c["label"].string ?: c["connector"].string ?: "a connector"
        val key = "c:${c["id"].string}"
        val review = {
            sheet = "A connector: $name" to @Composable {
                ConnectorAsked(
                    c,
                    allow = { act(key) { app.allowConnector(c) }; sheet = null },
                    dismiss = { act(key) { app.dismissConnectorRequest(c["id"].string!!) }; sheet = null },
                    openConnectors = { sheet = null; openConnectors() },
                )
            }
        }
        decisions += Decision(key, Lead.Icon(PlugIcon), "${c["by"].string ?: "An agent"} asks for a connector", name, answer = Answer("Review…", onClick = review), rest = emptyList(), open = review)
    }
    // What was noticed for you, on Needs you itself: news, counted nowhere, each a row as a decision is (the iPhone's).
    val news = ArrayList<Decision>()
    if (page) {
        for (n in inbox.notices) {
            val key = "n:${n["key"].string}"
            val dismiss = { act(key) { app.dismissNotice(n["key"].string!!) } }
            val see = { sheet = "Noticed" to @Composable { Notice(n) { dismiss(); sheet = null } } }
            news += Decision(key, Lead.Icon(if (n["severity"].string == "info") InfoIcon else AlertIcon), Inbox.from(n["source"].string ?: ""), n["title"].string ?: "", answer = null, rest = listOf(Answer("Dismiss") { dismiss() }), open = see)
        }
        for (f in inbox.facts) {
            val id = f["id"].string ?: continue
            val key = "f:$id"
            val see = { sheet = "A fact about you" to @Composable { Fact(f, keep = { words -> act(key) { app.keepFact(id, words) }; sheet = null }, drop = { act(key) { app.dropFact(id) }; sheet = null }) } }
            news += Decision(key, Lead.Icon(EditIcon), "${Primary.name} noticed about you", (f["text"].string ?: "").lineSequence().first(), answer = Answer("Keep") { act(key) { app.keepFact(id) } }, rest = listOf(Answer("Drop", danger = true) { act(key) { app.dropFact(id) } }, Answer("In my words", onClick = see)), open = see)
        }
    }
    // An approval its notification's Approve… (or a link to it) asked to see: its card at once, the whole request in front
    // of you, in the chat it waits in ([flow]) or among them all ([page]).
    if (page || flow) {
        val asked by app.approvalAsked.collectAsState()
        LaunchedEffect(asked, waiting) {
            val a = asked?.let { id -> waiting.firstOrNull { it["id"].string == id } } ?: return@LaunchedEffect
            if (flow && chatOf(a) != chat) return@LaunchedEffect
            app.approvalAsked.value = null
            card(a)
        }
    }
    // (Before the list may end: the loop just added has left it by the time its secret is said.)
    hook?.let { (name, secret) -> HookSecret(name, secret) { hook = null } }
    // In a chat ([chat]), above its message box (the owner's structure, 28 November 2026, I10's for the iPhone): what waits
    // there, its first answered in place, and how many more (the Inbox has them all); in your agent's, where nothing waits,
    // what was noticed for you, a tap from reading it.
    val here = if (chat != null) decisions.filter { it.chat == chat } else decisions
    // In a chat's flow, as the iPhone's chat has it (its NeedsCard; the lead's word of 30 November 2026, the iPhone the
    // reference): its first ask a message of its own, answered in place, and how many more wait, every ask at once a tap
    // away. Each ask a message of its own (the 28 November default) filled a small phone's screen with seven asks and no
    // word of the conversation: perf.ts' chatopen part.
    if (flow) Column(Modifier.fillMaxWidth()) {
        said?.let { Text(it, style = Type.meta, color = brand.danger, modifier = Modifier.padding(horizontal = Space.margin, vertical = Space.s1)) }
        here.firstOrNull()?.let { d -> key(d.key) { AskMessage(d, d.key in busy, more = if (here.size > 1) "${here.size - 1} more need you" to openAll else null) } }
    } else {
    val noticed = if (chat == Primary.HANDLE) inbox.notices.size + inbox.facts.size else 0
    if (chat != null && here.isEmpty() && noticed == 0) return
    if (!page && chat == null && decisions.isEmpty()) return
    if (chat != null) Column(Modifier.fillMaxWidth().padding(horizontal = Space.margin, vertical = Space.s1).clip(MaterialTheme.shapes.large).background(brand.raised)) {
        said?.let { Text(it, style = Type.meta, color = brand.danger, modifier = Modifier.padding(horizontal = Space.margin, vertical = Space.s1)) }
        here.firstOrNull()?.let { d -> key(d.key) { DecisionRow(d, d.key in busy) } }
        val more = when {
            here.size > 1 -> "${here.size - 1} more need you"
            here.isEmpty() -> "Noticed · $noticed"
            else -> null
        }
        more?.let { words ->
            if (here.isNotEmpty()) Hairline(inset = Space.margin)
            Row(
                Modifier
                    .fillMaxWidth()
                    .clickable(onClick = openAll)
                    .semantics(mergeDescendants = true) { role = androidx.compose.ui.semantics.Role.Button }
                    .heightIn(min = Space.touch)
                    .padding(horizontal = Space.margin, vertical = Space.s2),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(words, style = Type.rowTitle.copy(fontWeight = androidx.compose.ui.text.font.FontWeight.SemiBold), modifier = Modifier.weight(1f))
                Icon(ChevronIcon, null, Modifier.size(16.dp), tint = brand.quiet)
            }
        }
    } else Column(Modifier.fillMaxWidth()) {
        if (page) {
            said?.let { Text(it, style = Type.meta, color = brand.danger, modifier = Modifier.padding(horizontal = Space.margin)) }
            if (decisions.isEmpty() && news.isEmpty()) Text("Nothing needs you.", style = Type.body, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(Space.margin))
            // (No head, nor a count: the sheet's title, Waiting on you, says what these are.)
            if (decisions.isNotEmpty()) {
                Rows(decisions, busy)
                Hairline(inset = Space.margin)
                PageNote("Nothing leaves until you approve it. Unanswered, it's a no.")
            }
            if (news.isNotEmpty()) {
                SectionHead("Noticed")
                Rows(news, busy)
                Hairline(inset = Space.margin)
                PageNote("What your rules and the heartbeat told you, and what ${Primary.name} noticed about you. News: counted nowhere, and one you dismiss stays quiet until it changes.")
            }
            if (inbox.recent.isNotEmpty()) {
                val fleet by app.fleet.collectAsState()
                var showRecent by rememberSaveable { mutableStateOf(false) }
                Hairline(inset = Space.margin)
                Row(
                    Modifier
                        .fillMaxWidth()
                        .heightIn(min = Space.touch)
                        .clickable { showRecent = !showRecent }
                        .semantics(mergeDescendants = true) {
                            role = androidx.compose.ui.semantics.Role.Button
                            stateDescription = if (showRecent) "Expanded" else "Collapsed"
                        }
                        .padding(horizontal = Space.margin, vertical = Space.s3),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(Space.s2),
                ) {
                    Text("Recent decisions · ${inbox.recent.size}", style = Type.section, color = brand.quiet, modifier = Modifier.weight(1f))
                    Icon(ChevronIcon, null, Modifier.size(16.dp).rotate(if (showRecent) 90f else 0f), tint = brand.quiet)
                }
                if (showRecent) {
                    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(Space.s2)) {
                        for (a in inbox.recent) {
                            val receipt = Receipts.actionReceipt(
                                action = a,
                                deviceName = { id -> fleet?.names?.get(id) },
                                agentName = { id -> table.snapshot?.agents?.firstOrNull { it.id == id }?.name },
                            )
                            if (receipt != null) {
                                ReceiptCard(
                                    receipt = receipt,
                                    modifier = Modifier.padding(horizontal = Space.margin),
                                    wholeReceipt = a["receipt"].string,
                                )
                            } else {
                                Row(
                                    Modifier
                                        .fillMaxWidth()
                                        .padding(horizontal = Space.margin, vertical = Space.s1),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(Space.s2),
                                ) {
                                    Text(
                                        "${a["connector"].string ?: ""}.${a["tool"].string ?: ""} → ${a["target"].string ?: ""}",
                                        style = Type.meta,
                                        color = brand.ink,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                        modifier = Modifier.weight(1f),
                                    )
                                    Text(a["state"].string ?: "", style = Type.small, color = brand.quiet)
                                }
                            }
                        }
                    }
                }
            }
            return@Column
        }
        // (The one count, as Home's line says it: the decisions below are the same ones.)
        SectionHead("Needs you", count.takeIf { it > 0 } ?: decisions.size, tone = brand.needs)
        said?.let { Text(it, style = Type.meta, color = brand.danger, modifier = Modifier.padding(horizontal = Space.margin)) }
        Rows(decisions.take(limit), busy)
        if (decisions.size > limit) {
            Hairline(inset = Space.margin)
            Row(
                Modifier
                    .fillMaxWidth()
                    .clickable(onClick = openAll)
                    .semantics(mergeDescendants = true) { role = androidx.compose.ui.semantics.Role.Button }
                    .heightIn(min = Space.touch)
                    .padding(horizontal = Space.margin, vertical = Space.s3),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text("${decisions.size - limit} more", style = Type.rowTitle, modifier = Modifier.weight(1f))
                Icon(ChevronIcon, null, Modifier.size(16.dp), tint = brand.quiet)
            }
        }
        Hairline(inset = Space.margin)
    }
    }
    confirming?.let { a ->
        AlertDialog(
            onDismissRequest = { confirming = null },
            title = { Text("Approve and send?") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(Space.s2)) {
                    Before.line(a)?.let { Text(it, color = brand.needs) }
                    Text("${a["connector"].string}.${a["tool"].string} on ${a["target"].string ?: "its target"}, once, as soon as you approve. It can't be called back, and if it fails it isn't retried.")
                }
            },
            confirmButton = { TextButton(onClick = { confirming = null; act("a:${a["id"].string}") { app.decide(a, true) } }) { Text("Approve and send") } },
            dismissButton = { TextButton(onClick = { confirming = null }) { Text("Cancel") } },
        )
    }
    reviewing?.let { (id, yes) -> table.tasks.firstOrNull { it.id == id }?.let { AppAskSheet(app, it, yes, close = { reviewing = null }) } }
    sheet?.let { (title, body) ->
        ModalBottomSheet(onDismissRequest = { sheet = null }, sheetState = rememberFullSheet(), containerColor = MaterialTheme.colorScheme.surface) {
            Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).navigationBarsPadding().padding(bottom = Space.s4)) {
                if (title.isNotEmpty()) Text(title, style = Type.title, modifier = Modifier.padding(horizontal = Space.margin, vertical = Space.s2).semantics { heading() }, maxLines = 2, overflow = TextOverflow.Ellipsis)
                body()
            }
        }
    }
}

/**
 * An ask in its chat's flow, as Grok Bot's (I10's phone-gaps): a message of its own beside who asks (its agent's face; your
 * agent's I-beam for what is no agent's), who and what in a quiet grey bubble (a tap opens the whole of it), and its
 * answers under it, each a tap: its one answer as a grey pill, the rest in words (Deny in red). A connected app's is beside
 * nobody's face.
 */
@Composable
private fun AskMessage(d: Decision, busy: Boolean, more: Pair<String, () -> Unit>? = null) {
    val brand = LocalBrand.current
    TheirBubble(
        face = {
            when (val lead = d.lead) {
                is Lead.Agent -> AgentMarkView(lead.row.agent, lead.row.avatar, 28.dp, dot = false)
                is Lead.App -> AppFace(28.dp)
                is Lead.Icon -> PrimaryMark(28.dp)
            }
        },
        below = {
            FlowRow(horizontalArrangement = Arrangement.spacedBy(Space.s2), verticalArrangement = Arrangement.spacedBy(Space.s1)) {
                d.answer?.let { a -> AnswerPill(a.label, a.onClick, enabled = !busy) }
                for (r in d.rest) TextButton(onClick = r.onClick, enabled = !busy) { Text(r.label, color = if (r.danger) brand.danger else brand.ink) }
            }
            // (How many more wait, every ask at once a tap away.)
            more?.let { (words, open) ->
                Row(
                    Modifier
                        .clickable(onClick = open)
                        .semantics(mergeDescendants = true) { role = androidx.compose.ui.semantics.Role.Button }
                        .heightIn(min = Space.touch),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(Space.s1),
                ) {
                    Text(words, style = Type.rowTitle.copy(fontWeight = androidx.compose.ui.text.font.FontWeight.SemiBold))
                    Icon(ChevronIcon, null, Modifier.size(16.dp), tint = brand.quiet)
                }
            }
        },
    ) {
        AskWords(d)
    }
}

/** An ask's words in its bubble: who asks (a connected app's line whole, any other's two lines at most) and what. */
@Composable
internal fun AskWords(d: Decision) {
    Column(Modifier.clickable(onClick = d.open).semantics(mergeDescendants = true) { role = androidx.compose.ui.semantics.Role.Button }, verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Text(d.who, style = Type.meta, color = LocalBrand.current.quiet, maxLines = if (d.lead is Lead.App) Int.MAX_VALUE else 2, overflow = TextOverflow.Ellipsis)
        Text(
            androidx.compose.ui.text.buildAnnotatedString {
                d.code?.let { withStyle(Type.monoInline) { append(it) }; if (d.what.isNotEmpty()) append(" · ") }
                append(d.what)
            },
            style = Type.body,
        )
    }
}

/** Decisions as rows, between hairlines. */
@Composable
private fun Rows(decisions: List<Decision>, busy: Set<String>) {
    decisions.forEachIndexed { i, d ->
        if (i > 0) Hairline(inset = Space.margin + 32.dp + Space.s3)
        key(d.key) { DecisionRow(d, d.key in busy) }
    }
}

/** A section's note, under it: quiet words. */
@Composable
private fun PageNote(text: String) {
    Text(text, style = Type.meta, color = LocalBrand.current.quiet, modifier = Modifier.padding(horizontal = Space.margin, vertical = Space.s2))
}

/**
 * A decision as a row: what leads it, who asks (quiet; a connected app's line whole) and what (in weight, two lines at most),
 * and its one answer as a grey pill (a connected app's under them). A tap opens the whole of it; a long press, or a screen
 * reader's actions, the rest (Deny, Decline, More).
 */
@OptIn(androidx.compose.foundation.ExperimentalFoundationApi::class)
@Composable
internal fun DecisionRow(d: Decision, busy: Boolean) {
    val brand = LocalBrand.current
    var menu by remember { mutableStateOf(false) }
    // (A connected app's answer is under its line, which is whole: beside it, a name as long as one can be was broken inside its
    // words on a small phone.)
    val under = d.lead is Lead.App
    Box {
        Row(
            Modifier
                .fillMaxWidth()
                .combinedClickable(onClick = d.open, onLongClick = if (d.rest.isNotEmpty()) ({ menu = true }) else null)
                .semantics(mergeDescendants = true) {
                    role = androidx.compose.ui.semantics.Role.Button
                    if (d.rest.isNotEmpty()) customActions = d.rest.map { r -> androidx.compose.ui.semantics.CustomAccessibilityAction(r.label) { r.onClick(); true } }
                }
                .heightIn(min = 64.dp)
                .padding(horizontal = Space.margin, vertical = Space.s3),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(Space.s3),
        ) {
            Box(Modifier.size(32.dp), contentAlignment = Alignment.Center) {
                when (val lead = d.lead) {
                    is Lead.Agent -> AgentMarkView(lead.row.agent, lead.row.avatar, 28.dp)
                    is Lead.App -> AppFace(32.dp)
                    is Lead.Icon -> Box(Modifier.size(32.dp).clip(CircleShape).background(brand.ink.copy(alpha = 0.06f)), contentAlignment = Alignment.Center) {
                        Icon(lead.icon, null, Modifier.size(16.dp), tint = brand.quiet)
                    }
                }
            }
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(d.who, style = Type.meta, color = brand.quiet, maxLines = if (d.lead is Lead.App) Int.MAX_VALUE else 1, overflow = TextOverflow.Ellipsis)
                Text(
                    androidx.compose.ui.text.buildAnnotatedString {
                        d.code?.let { withStyle(Type.monoInline) { append(it) }; if (d.what.isNotEmpty()) append(" · ") }
                        append(d.what)
                    },
                    style = Type.rowTitle.copy(fontWeight = androidx.compose.ui.text.font.FontWeight.SemiBold),
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
                if (under) d.answer?.let { a -> AnswerPill(a.label, a.onClick, enabled = !busy) }
            }
            if (!under) d.answer?.let { a -> AnswerPill(a.label, a.onClick, enabled = !busy) }
        }
        DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
            for (r in d.rest) DropdownMenuItem(text = { Text(r.label, color = if (r.danger) brand.danger else brand.ink) }, onClick = { menu = false; r.onClick() })
        }
    }
}

/** An answer's colours: a grey pill in the ink (the iPhone's), never a filled button. */
@Composable
internal fun pillColors() = androidx.compose.material3.ButtonDefaults.filledTonalButtonColors(containerColor = LocalBrand.current.ink.copy(alpha = 0.08f), contentColor = LocalBrand.current.ink)

/** An answer in place: a grey pill in the ink (the iPhone's), never a filled button. */
@Composable
internal fun AnswerPill(label: String, onClick: () -> Unit, enabled: Boolean = true) {
    androidx.compose.material3.FilledTonalButton(
        onClick = onClick,
        enabled = enabled,
        colors = pillColors(),
        contentPadding = androidx.compose.foundation.layout.PaddingValues(horizontal = 16.dp, vertical = 4.dp),
        modifier = Modifier.heightIn(min = 40.dp),
        // (Two lines where it is narrow and the text is large, never its first word alone: a tablet's sidebar.)
    ) { Text(label, style = Type.word.copy(fontSize = 15.sp), maxLines = 2, textAlign = androidx.compose.ui.text.style.TextAlign.Center) }
}

/** What leads an item: its agent's mark (still), a connected app's plug (never a face), or an icon for what is no task's. */
internal sealed interface Lead {
    class Agent(val row: Work.Row) : Lead
    data object App : Lead
    class Icon(val icon: ImageVector) : Lead
}

/** An answer: its words, whether it says no to something (in red where it is listed), and what it does. */
internal class Answer(val label: String, val danger: Boolean = false, val onClick: () -> Unit)

@Composable
private fun Who(lead: Lead, text: String) {
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
        when (lead) {
            is Lead.Agent -> AgentMarkView(lead.row.agent, lead.row.avatar, 20.dp)
            is Lead.App -> AppFace(22.dp)
            is Lead.Icon -> Box(Modifier.size(22.dp).clip(CircleShape).background(MaterialTheme.colorScheme.onSurface.copy(alpha = 0.06f)), contentAlignment = Alignment.Center) {
                Icon(lead.icon, null, Modifier.size(14.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
        Text(text, style = Type.meta, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = if (lead is Lead.App) Int.MAX_VALUE else 1, overflow = TextOverflow.Ellipsis)
    }
}

/**
 * An approval, compact: who asks and what (its task, where an agent asks as it works), what it would call and on what, in
 * mono, what it means (a delete can't be brought back, a post is seen by others) and when no answer becomes no; then
 * Allow once (a delete asks once more), Deny, and More: the whole card, with the request itself. A connected app's is allowed
 * there alone. What Invincible says of a call like it is over what it means.
 */
@Composable
internal fun AskItem(a: Json, row: Work.Row?, who: String, decide: (Boolean) -> Unit, more: () -> Unit, lead: Boolean = true) {
    val brand = LocalBrand.current
    val ask = AppAsk.of(a, a["connector"].string ?: "")
    val kind = a["class"].string
    var confirming by remember { mutableStateOf(false) }
    val left = (a["expires"].long ?: 0) - System.currentTimeMillis()
    Column(Modifier.fillMaxWidth().padding(horizontal = Space.s4, vertical = Space.s3), verticalArrangement = Arrangement.spacedBy(Space.s2)) {
        Who(if (ask != null) Lead.App else if (row != null) Lead.Agent(row) else Lead.Icon(ShieldIcon), ask?.line ?: if (row != null) "${row.agentName} · ${row.title}" else "$who asks")
        Text("${a["connector"].string}.${a["tool"].string}  ${a["target"].string ?: ""}".trim(), style = Type.mono.copy(fontSize = Type.body.fontSize), color = MaterialTheme.colorScheme.onSurface)
        for (said in listOfNotNull(ask?.note, Before.line(a))) Text(said, style = Type.meta, color = brand.needs)
        val warn = when (kind) { "delete" -> "It can't be brought back once deleted."; "outward" -> "Others can see it once it's sent."; else -> null }
        Text(
            listOfNotNull(warn, if (left > 60_000) "No answer within ${within(left)} is a no." else "It expires now: no answer is a no.").joinToString(" "),
            style = Type.meta,
            color = if (warn != null) brand.needs else MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Row(horizontalArrangement = Arrangement.spacedBy(Space.s2), verticalAlignment = Alignment.CenterVertically) {
            ActionButton(if (ask != null) "Review…" else if (kind == "delete") "Allow delete…" else "Allow once", { if (ask != null) more() else if (kind == "delete") confirming = true else decide(true) }, primary = lead)
            ActionButton("Deny", { decide(false) }, primary = false)
            TextButton(onClick = more) { Text("More", style = Type.word.copy(fontSize = 14.sp)) }
        }
    }
    if (confirming) {
        AlertDialog(
            onDismissRequest = { confirming = false },
            title = { Text("Allow this delete?") },
            text = { Text("${a["connector"].string}.${a["tool"].string} on ${a["target"].string ?: "its target"}. It can't be brought back once deleted.") },
            confirmButton = { TextButton(onClick = { confirming = false; decide(true) }) { Text("Allow delete", color = brand.failed) } },
            dismissButton = { TextButton(onClick = { confirming = false }) { Text("Cancel") } },
        )
    }
}
