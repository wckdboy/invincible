package sh.invincible.bot.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextField
import androidx.compose.material3.TextFieldDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import sh.invincible.bot.app.AppModel
import sh.invincible.bot.core.Find
import sh.invincible.bot.core.Primary
import sh.invincible.bot.core.Roster
import sh.invincible.bot.core.ThisDevice
import sh.invincible.bot.core.get
import sh.invincible.bot.core.string

/*
 * Search, from the list's pill (the lead's word of 29 November 2026: as the iPhone's and the PWA's, core's Find): one field
 * at the bottom, above the keyboard, and as you type, what holds your words, above it: your agent and your agents, then
 * the rooms, each as the list shows it; then your chats; then a page, only where its name does. Before you type, nothing.
 */

/** The pages search finds by their names; Needs you, the Inbox until 27 November 2026, by that name too. */
internal val SEARCH_PAGES = listOf(
    Find.Page("p:inbox", "Needs you", aka = "inbox"),
    Find.Page("p:agents", "Agents"),
    Find.Page("p:chats", "All chats"),
    Find.Page("p:keys", "Keys"),
    Find.Page("p:connectors", "Connectors"),
    Find.Page("p:settings", "Settings"),
)

/** One thing found: its face, its words ([app]: a connected app's label, which begins them where they are its ask), and what a
 * tap opens. */
internal class Found(val key: String, val face: @Composable () -> Unit, val title: String, val about: String?, val app: String? = null, val open: () -> Unit)

@Composable
fun SearchScreen(app: AppModel, nav: Nav, back: () -> Unit) {
    var query by rememberSaveable { mutableStateOf("") }
    val table by app.table.collectAsState()
    val chats by app.chat.chats.collectAsState()
    // (Your agent's row is found by what the list says of it: Roster.homePrimaryLine, as its row reads it.)
    val bubbles by app.chat.bubbles.collectAsState()
    val chatTitle by app.chat.title.collectAsState()
    val live by app.chat.live.collectAsState()
    val focus = remember { FocusRequester() }
    LaunchedEffect(Unit) {
        focus.requestFocus()
        runCatching { app.chat.loadChats() }
    }
    val q = query.trim()
    val primaryLine = Roster.homePrimaryLine(
        here = live,
        step = bubbles.lastOrNull { it.streaming }?.steps?.lastOrNull(),
        turns = table.turns,
        runs = emptyList(),
        unread = table.unread.map { it["title"].string },
        latest = bubbles.lastOrNull { it.text.isNotBlank() }?.text,
        title = chatTitle,
    )
    val rows = listOf(Find.Row("primary", Primary.HANDLE, Primary.name, primaryLine)) + table.home.map { Find.Row(it.row.kind, it.row.id, it.row.name, it.row.plain) }
    val avatars = table.home.associate { it.row.id to it.row.avatar }
    val apps = table.home.associate { (it.row.kind to it.row.id) to it.row.app }
    val found = Find.of(q, rows, chats, SEARCH_PAGES)
    fun row(r: Find.Row): Found = when (r.kind) {
        "primary" -> Found("primary", { PrimaryMark(28.dp) }, r.name, r.line) { app.chat.openLatest(); nav.replace("chat") }
        "room" -> Found("room:${r.id}", { RoomFace(28.dp) }, r.name, r.line, apps[r.kind to r.id]) { nav.replace(Nav.room(r.id)) }
        else -> Found("agent:${r.id}", { AgentMarkView(r.id, avatars[r.id], 28.dp) }, r.name, r.line, apps[r.kind to r.id]) { nav.replace(Nav.agent(r.id)) }
    }
    fun page(p: Find.Page): Found {
        val (icon, about, route) = when (p.key) {
            "p:inbox" -> Triple(TrayIcon, "Everything that waits for you", "inbox")
            "p:agents" -> Triple(agentsIcon, "Your agents and their rooms", "agents")
            "p:chats" -> Triple(ChatsIcon, "Your conversations with ${Primary.name}", "chats")
            "p:keys" -> Triple(KeyIcon, "Your providers' and services' keys", "keys")
            "p:connectors" -> Triple(PlugIcon, "Mail, calendars, GitHub and MCP servers", "connectors")
            else -> Triple(GearIcon, "Notifications, this ${ThisDevice.kind}, your node", "settings")
        }
        return Found(p.key, { Glyph(icon) }, p.title, about) { nav.replace(route) }
    }
    val sections = listOf(
        "Agents" to found.agents.map(::row),
        "Rooms" to found.rooms.map(::row),
        "Chats" to found.chats.mapNotNull { c -> c["id"].string?.let { id -> Found("c:$id", { Glyph(ChatsIcon) }, c["title"].string ?: "A chat", null) { app.chat.open(id); nav.replace("chat") } } },
        "Pages" to found.pages.map(::page),
    )
    // (Its field at the bottom, above the keyboard, where the list's search pill was: what it finds above the field.)
    Column(Modifier.fillMaxSize().imePadding()) {
        LazyColumn(Modifier.weight(1f).fillMaxWidth()) {
            for ((title, items) in sections) section(title, items)
            if (q.isNotEmpty() && found.none) item(key = "none") {
                Text("Nothing says “$q”.", style = Type.body, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(Space.margin))
            }
        }
        Hairline()
        Row(Modifier.fillMaxWidth().padding(horizontal = Space.s1, vertical = Space.s1), verticalAlignment = Alignment.CenterVertically) {
            IconButton(onClick = back, modifier = Modifier.semantics { contentDescription = "Back" }) { Icon(BackIcon, null) }
            TextField(
                value = query,
                onValueChange = { query = it },
                placeholder = { Text("Search", style = Type.body) },
                textStyle = Type.body,
                singleLine = true,
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                // (The keyboard's search opens the first thing found, as Enter does in the PWA's.)
                keyboardActions = KeyboardActions(onSearch = { sections.firstNotNullOfOrNull { it.second.firstOrNull() }?.open?.invoke() }),
                colors = TextFieldDefaults.colors(
                    focusedContainerColor = Color.Transparent, unfocusedContainerColor = Color.Transparent,
                    focusedIndicatorColor = Color.Transparent, unfocusedIndicatorColor = Color.Transparent,
                ),
                modifier = Modifier.weight(1f).focusRequester(focus).semantics { contentDescription = "Search agents, rooms and chats" },
            )
        }
    }
}

/** A page's or a chat's mark, where an agent's face would be. */
@Composable
private fun Glyph(icon: ImageVector) = Icon(icon, null, Modifier.size(20.dp), tint = MaterialTheme.colorScheme.onSurface)

private fun LazyListScope.section(title: String, found: List<Found>) {
    if (found.isEmpty()) return
    item(key = "h:$title") { SectionHead(title, found.size, modifier = Modifier.semantics { heading() }) }
    items(found, key = { it.key }) { FoundRow(it) }
}

@Composable
internal fun FoundRow(f: Found) {
    val brand = LocalBrand.current
    Row(
        Modifier
            .fillMaxWidth()
            .clickable(onClick = f.open)
            .clearAndSetSemantics {
                role = Role.Button
                contentDescription = listOfNotNull(f.title, f.about).joinToString(", ")
            }
            .heightIn(min = 56.dp)
            .padding(horizontal = Space.margin, vertical = Space.s2),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(Space.s3),
    ) {
        Box(Modifier.size(28.dp), contentAlignment = Alignment.Center) { f.face() }
        Column(Modifier.weight(1f)) {
            Text(f.title, style = Type.rowTitle, maxLines = 2, overflow = TextOverflow.Ellipsis)
            f.about?.takeIf { it.isNotEmpty() }?.let { RowLine(it, f.app, Type.meta, brand.quiet, maxLines = 1) }
        }
    }
}
