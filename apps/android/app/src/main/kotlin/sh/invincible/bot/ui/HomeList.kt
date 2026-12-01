package sh.invincible.bot.ui

import android.text.format.DateFormat
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.FloatingActionButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.isTraversalGroup
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.traversalIndex
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import sh.invincible.bot.app.AppModel
import sh.invincible.bot.core.AgentMark
import sh.invincible.bot.core.AgentState
import sh.invincible.bot.core.ListTime
import sh.invincible.bot.core.Primary
import sh.invincible.bot.core.Roster
import sh.invincible.bot.core.get
import sh.invincible.bot.core.string
import java.time.ZoneId

/*
 * Home (the owner's word, 28 November 2026, after Grok Bot: "like a chat app, with the primary at the top, the other
 * agents, and a settings menu"; I10's page as the lead approved it): a list, as a messaging app's. Its bar: Settings (the
 * gear) and "Invincible". At its bottom, within a thumb's reach (the owner's word, 28 November 2026): search, a pill that
 * opens the search of agents, rooms and chats with its field above the keyboard, and + (a new chat with your agent, a new agent,
 * a new room), the rows scrolling under them, and under those the node's quiet line (its name, and Connected). Your agent pinned first, a card one step off the page; then every agent and room by what it last did, the latest first (Roster.homeRows: the PWA's
 * lib/roster.ts homeRows, held to the vectors): its face, its name, its line in plain words (RosterRow.plain), when (as a
 * chat app says it: ListTime), and an ink dot where something waits on you or is new (I10's phone-gaps, the lead's word of
 * 28 November 2026: no count, no colour, no state dot; the face breathes while it works and knocks while it waits). A row
 * opens its chat. On a tablet the same list is the sidebar, beside the chat open.
 */

/**
 * The list. [open] opens an address (Nav's), [settings] the settings; [current] marks the row of the chat open beside it
 * (a tablet's sidebar; null on a phone, where the list is a page of its own).
 */
@Composable
fun HomeList(app: AppModel, open: (String) -> Unit, settings: () -> Unit, current: String? = null, modifier: Modifier = Modifier) {
    val table by app.table.collectAsState()
    val reach by app.reach.collectAsState()
    // (Your agent's row says the latest words of your chat with it: that chat is read once the node has answered, as it
    // was when the chat was home, so the row can say them and a tap opens it at once.)
    val answered = table.snapshot != null && table.asOf == null
    LaunchedEffect(answered) { if (answered) app.chat.openLatest() }
    val minute = rememberMinute()
    val now = minute * 60_000
    val times = rememberListTime()
    // (A task's thread marks its agent's row.)
    val marked = current?.removePrefix("task:")?.takeIf { current.startsWith("task:") }?.let { id -> table.tasks.firstOrNull { it.id == id }?.assignee?.let(Nav::agent) } ?: current
    val list = rememberLazyListState()
    // (The card comes once the node has answered, after the list is drawn: put above your agent's row, it would be left
    // above the list's top, as the list holds on to its first row by its key. At the top, the top stays in view, so the
    // card shows; scrolled down, the list stays where it is. Where the list was is what it was before the card: with it, a
    // list that just fitted is at neither.)
    val top = remember { ListTop().also { if (reach == null) it.seen(list.firstVisibleItemIndex, list.firstVisibleItemScrollOffset) } }
    LaunchedEffect(reach != null) {
        if (reach == null) androidx.compose.runtime.snapshotFlow { list.firstVisibleItemIndex to list.firstVisibleItemScrollOffset }.collect { (index, offset) -> top.seen(index, offset) }
        else if (top.held) list.scrollToItem(0)
    }
    var makingRoom by remember { mutableStateOf(false) }
    Box(modifier.fillMaxSize()) {
      Column(Modifier.fillMaxSize()) {
        HomeBar(settings = settings)
        // (The rows end clear of search and +, which sit over them.)
        LazyColumn(state = list, modifier = Modifier.fillMaxSize(), contentPadding = PaddingValues(bottom = ACTIONS_ROOM)) {
            // (What needs you is in each chat now, its count on its row: an agent's asks in its own, the rest in your agent's.)
            // (It holds exactly its model's items, each by its key: HomeItem, in ChatItems.kt.)
            items(HomeItem.of(reach, table.home), key = { it.key }) { item ->
                when (item) {
                    // (While it can't reach this phone when the app is closed: the card that says so, at the top.)
                    HomeItem.Reach -> ReachCard(app)
                    HomeItem.Primary -> {
                        // (Pinned first, it says no time. What its chat holds is read here alone: an answer as it streams redraws
                        // this row, never the list.)
                        val bubbles by app.chat.bubbles.collectAsState()
                        val chatTitle by app.chat.title.collectAsState()
                        val live by app.chat.live.collectAsState()
                        HomeRowView(
                            name = Primary.name,
                            // (Never what waits on you, which its count says: Roster.homePrimaryLine, the PWA's.)
                            line = Roster.homePrimaryLine(
                                here = live,
                                step = bubbles.lastOrNull { it.streaming }?.steps?.lastOrNull(),
                                turns = table.turns,
                                runs = emptyList(),
                                unread = table.unread.map { it["title"].string },
                                latest = bubbles.lastOrNull { it.text.isNotBlank() }?.text,
                                title = chatTitle,
                            ),
                            time = null,
                            // (What waits on you that is no agent's, or an answer of its you haven't read: its dot. An agent's own asks
                            // mark its own row.)
                            mark = if (table.primaryNeeds > 0) "Needs you" else if (table.unread.isNotEmpty()) "New" else null,
                            selected = marked == "chat",
                            face = { PrimaryMark(44.dp) },
                            pinned = true,
                        ) {
                            // (Your latest kept chat, the first time this session; whatever chat is open after that.)
                            app.chat.openLatest()
                            open("chat")
                        }
                    }
                    is HomeItem.Row -> {
                        val row = item.row
                        HomeRowView(
                            name = row.row.name,
                            line = row.row.plain,
                            app = row.row.app,
                            // (None said where none is known: an agent kept on the phone before its making was.)
                            time = row.at.takeIf { it > 0 }?.let { times.of(it, now) },
                            mark = if (row.count > 0 || row.row.needs) "Needs you" else if (row.row.unread) "New" else null,
                            state = row.row.state,
                            selected = marked == (if (row.row.kind == "agent") Nav.agent(row.row.id) else Nav.room(row.row.id)),
                            face = {
                                if (row.row.kind == "agent") {
                                    // (Working breathes, by its glow's layer; waiting on you knocks three times as something new waits on
                                    // it, by its own layer's turn, then rests: the render thread's alone; the rest are still.)
                                    AgentMarkView(row.row.id, row.row.avatar, 44.dp, state = AgentMark.state(row.row.state), live = true, knock = table.knocks[row.row.id] ?: 0, dot = false)
                                } else {
                                    RoomFace()
                                }
                            },
                        ) { open(if (row.row.kind == "agent") Nav.agent(row.row.id) else Nav.room(row.row.id)) }
                    }
                }
            }
        }
      }
        ListActions(
            search = { open("search") },
            newChat = {
                app.chat.fresh()
                open("chat")
            },
            // (A new agent is your agent's to make, as you ask it: a new chat, with the ask begun in its message box.)
            newAgent = { app.shared.value = AppModel.Shared("Make me a new agent: ", emptyList()) },
            // (A room is made on the node, its name and its agents asked here; only where this phone may.)
            newRoom = if (app.can("fleet:admin")) ({ makingRoom = true }) else null,
            foot = { NodeLine(app) },
            modifier = Modifier.align(Alignment.BottomCenter),
        )
    }
    if (makingRoom) NewRoomSheet(app, close = { makingRoom = false }, made = { id -> makingRoom = false; open(Nav.room(id)) })
}

/** The fade above search and + (0.3 of their 88 dp until the node's line came under them). */
private val FADE = 26.dp

/** The node's line's height: one line of the small mono face. */
private val NODE_LINE = 16.dp

/** What the list keeps clear for search and + at its bottom: their 56 dp, the node's line and the space under them, and
 * the fade above. */
private val ACTIONS_ROOM = 56.dp + Space.s2 + NODE_LINE + Space.s3 + Space.s5

/** How far your agent's card sits in from the list's edges. */
private val CARD_INSET = Space.s2

/**
 * How this phone says when, for the list and a chat's marks (ListTime): in its time zone, in the app's words (English)
 * with its region (ListTime.speaking), its clock as it is set (24 hours or 12, as Settings has it), its numeric date and
 * its date with the month's short name, as Android's own DateFormat writes them there.
 */
@Composable
internal fun rememberListTime(): ListTime {
    val locale = ListTime.speaking(LocalConfiguration.current.locales[0])
    val hours24 = DateFormat.is24HourFormat(LocalContext.current)
    val zone = ZoneId.systemDefault()
    return remember(locale, hours24, zone) {
        ListTime(
            zone, locale, clock = DateFormat.getBestDateTimePattern(locale, if (hours24) "Hm" else "hm"), date = DateFormat.getBestDateTimePattern(locale, "yMd"),
            day = DateFormat.getBestDateTimePattern(locale, "yMMMd"),
        )
    }
}

/** The list's bar: the settings and the app's name (search and + are at the list's bottom). */
@Composable
private fun HomeBar(settings: () -> Unit) {
    Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(horizontal = Space.s1), verticalAlignment = Alignment.CenterVertically) {
        IconButton(onClick = settings, modifier = Modifier.semantics { contentDescription = "Settings" }) { Icon(GearIcon, null, Modifier.size(22.dp)) }
        Text(Primary.name, style = Type.title, modifier = Modifier.weight(1f).padding(start = Space.s1).semantics { heading() })
    }
}

/**
 * The list's search and + at its bottom, within a thumb's reach (the owner's word, 28 November 2026; I10's iPhone and the
 * web the same): search a pill, + Material's round button at the right, its menu over it (New chat, New agent, and New
 * room where this phone may make one); under them, [foot] (the node's line). Over the rows, which scroll under a fade into
 * the page and end clear of them; after them in the order TalkBack and the keys take. Above the gesture bar: the root
 * keeps the system's insets.
 */
@Composable
private fun ListActions(search: () -> Unit, newChat: () -> Unit, newAgent: () -> Unit, newRoom: (() -> Unit)?, foot: @Composable () -> Unit, modifier: Modifier = Modifier) {
    val brand = LocalBrand.current
    var adding by remember { mutableStateOf(false) }
    // (The fade into the page over its top 26 dp, as tall as before the node's line came under it.)
    val fade = with(LocalDensity.current) { FADE.toPx() }
    Column(
        modifier
            .fillMaxWidth()
            .background(Brush.verticalGradient(0f to brand.paper.copy(alpha = 0f), 1f to brand.paper, startY = 0f, endY = fade))
            .padding(start = Space.margin, end = Space.margin, top = Space.s5, bottom = Space.s3)
            .semantics {
                isTraversalGroup = true
                traversalIndex = 1f
            },
        verticalArrangement = Arrangement.spacedBy(Space.s2),
    ) {
      Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s3)) {
        SearchPill(search, Modifier.weight(1f))
        Box {
            FloatingActionButton(
                onClick = { adding = true },
                shape = CircleShape,
                containerColor = brand.ink,
                contentColor = brand.onInk,
                modifier = Modifier.semantics { contentDescription = "New" },
            ) { Icon(PlusIcon, null, Modifier.size(24.dp)) }
            DropdownMenu(expanded = adding, onDismissRequest = { adding = false }) {
                DropdownMenuItem(text = { Text("New chat") }, leadingIcon = { Icon(ComposeIcon, null) }, onClick = { adding = false; newChat() })
                // (A new agent a person and a plus; a new room the mark its row wears in the list, RoomFace's.)
                DropdownMenuItem(text = { Text("New agent") }, leadingIcon = { Icon(PersonAddIcon, null) }, onClick = { adding = false; newAgent() })
                if (newRoom != null) DropdownMenuItem(text = { Text("New room") }, leadingIcon = { Icon(agentsIcon, null) }, onClick = { adding = false; newRoom() })
            }
        }
      }
        foot()
    }
}

/**
 * The node's quiet line at the list's foot, under search and + (the polish plan's, 29 November 2026; the web desk's
 * sidebar foot says its node the same way, desk-nav.ts' machine): a dot, the node's name in the mono face, and how it
 * stands in a word beside it. Reached: the dot in the ink with a soft ring round it, "Connected"; not reached, a grey dot
 * and "Can't reach it" (being offline isn't an error: the banner over the page says the rest, with Retry); not known yet,
 * a grey dot and "Connecting". With more than one node, how many are online beside its name. One line, its words read
 * together.
 */
@Composable
private fun NodeLine(app: AppModel) {
    val paired by app.paired.collectAsState()
    val link by app.online.collectAsState()
    val problem by app.problem.collectAsState()
    val fleet by app.fleet.collectAsState()
    val brand = LocalBrand.current
    val reached = sh.invincible.bot.core.reachShown(link, refused = sh.invincible.bot.core.refusalShown(problem) != null)
    val named = paired?.nodeName ?: paired?.fleetName
    val name = named ?: "This node"
    val online = fleet?.takeIf { it.nodes > 1 }?.let { "${it.online}/${it.nodes} online" }
    val words = when (reached) {
        true -> "Connected"
        false -> "Can't reach it"
        null -> "Connecting"
    }
    Row(
        Modifier
            .fillMaxWidth()
            .heightIn(min = NODE_LINE)
            .clearAndSetSemantics { contentDescription = listOfNotNull(name, online, words).joinToString(", ") },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(Space.s2),
    ) {
        Box(Modifier.size(10.dp), contentAlignment = Alignment.Center) {
            if (reached == true) Box(Modifier.size(10.dp).clip(CircleShape).background(brand.ink.copy(alpha = 0.16f)))
            Box(Modifier.size(6.dp).clip(CircleShape).background(if (reached == true) brand.ink else brand.quiet))
        }
        // (Its word beside its name, never at the line's end, where it would sit under + as if it were its label.)
        Row(Modifier.weight(1f, fill = false), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s1)) {
            // (Its name a machine value, in mono; how many are online beside it a count, in the sans: DESIGN.md's "Type".)
            Text(
                buildAnnotatedString {
                    if (named != null) withStyle(SpanStyle(fontFamily = Type.mono.fontFamily, letterSpacing = 0.sp)) { append(named) } else append(name)
                    online?.let { append(" · $it") }
                },
                Modifier.weight(1f, fill = false),
                style = Type.small.copy(lineHeight = NODE_LINE.value.sp),
                color = brand.quiet,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text("· $words", style = Type.small, color = brand.quiet, maxLines = 1)
        }
    }
}

/** The search, as a pill at the list's bottom: a tap opens the search of agents, rooms and chats, its field above the keyboard. */
@Composable
private fun SearchPill(open: () -> Unit, modifier: Modifier = Modifier) {
    val brand = LocalBrand.current
    Row(
        modifier
            .clip(CircleShape)
            .background(brand.raised)
            .clickable(onClick = open)
            .clearAndSetSemantics {
                role = Role.Button
                contentDescription = "Search agents, rooms and chats"
            }
            .heightIn(min = 48.dp)
            .padding(horizontal = Space.s4),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(Space.s2),
    ) {
        Icon(SearchIcon, null, Modifier.size(18.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
        Text("Search", style = Type.body, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

/** A room's face: what a group is, in a circle of its own. */
@Composable
internal fun RoomFace(size: Dp = 44.dp) {
    Box(Modifier.size(size).clip(CircleShape).background(LocalBrand.current.raised), contentAlignment = Alignment.Center) {
        Icon(agentsIcon, null, Modifier.size(size / 2), tint = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

/** Whether the list was at its top before its card came, which is put above it: then the card shows. One drawn with its card
 * (come back to) stays where it was. */
internal class ListTop {
    var held = false
        private set

    /** Where the list is, without its card. */
    fun seen(index: Int, offset: Int) { held = index == 0 && offset == 0 }
}

/** What a row of the list is on: nothing; your agent's, its card; the chosen one, whoever's, a step past that. */
internal fun homeRowFill(brand: Brand, pinned: Boolean, selected: Boolean): Color = if (selected) brand.active else if (pinned) brand.raised else Color.Transparent

/**
 * A row, as a messaging app's: its face, its name, its line in the quiet ink (never a colour, never bold), and at its end
 * when that was, and a small ink dot where something waits on you or is new ([mark], its words to a screen reader; never
 * a number). At least 72 dp tall. [pinned]: your agent's, set apart as a card one step off the page (the polish plan's
 * subtle tint, 29 November 2026, in our own look: DESIGN.md's cards are filled, never outlined, and colour means only
 * status), inset so its face lines up with every other row's. Chosen (its page beside the list, on a tablet), a row is a card
 * one step further, your agent's as any other's: one row looks chosen, and choosing it moves nothing.
 */
@Composable
internal fun HomeRowView(
    name: String,
    line: String,
    time: String?,
    mark: String?,
    selected: Boolean,
    face: @Composable () -> Unit,
    state: AgentState? = null,
    pinned: Boolean = false,
    app: String? = null,
    onClick: () -> Unit,
) {
    val brand = LocalBrand.current
    val card = pinned || selected
    Row(
        Modifier
            .fillMaxWidth()
            .then(if (card) Modifier.padding(horizontal = CARD_INSET, vertical = if (pinned) Space.s1 else 0.dp).clip(MaterialTheme.shapes.medium) else Modifier)
            .background(homeRowFill(brand, pinned, selected))
            .clickable(onClick = onClick)
            .clearAndSetSemantics {
                role = Role.Button
                contentDescription = listOfNotNull(name, state?.words, line.takeIf { it.isNotEmpty() }, mark, time).distinct().joinToString(", ")
                if (selected) this.selected = true
            }
            .heightIn(min = 72.dp)
            .padding(horizontal = if (card) Space.margin - CARD_INSET else Space.margin, vertical = Space.s2),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(Space.s3),
    ) {
        Box(Modifier.size(44.dp), contentAlignment = Alignment.Center) { face() }
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(name, style = Type.title.copy(fontSize = 17.sp), maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (line.isNotEmpty()) RowLine(line, app, Type.body, MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1)
        }
        Column(Modifier.widthIn(min = 28.dp), horizontalAlignment = Alignment.End, verticalArrangement = Arrangement.spacedBy(Space.s2)) {
            // (Its line kept where no time is said, your agent's pinned row: its dot sits level with every other.)
            Text(time ?: "", style = Type.meta, color = brand.quiet, maxLines = 1)
            // (Where it sits whether or not it shows, so a row never moves as its dot comes and goes.)
            Box(Modifier.size(10.dp).clip(CircleShape).background(if (mark != null) brand.ink else Color.Transparent))
        }
    }
}
