package sh.invincible.bot.core

/*
 * The list's search: what the pill at the list's bottom finds (the lead's word of 29 November 2026: as the iPhone's,
 * Home.filter and then Chats.filter, and the PWA's lib/find.ts). Pure, unit-tested.
 */
object Find {
    /** A row of the list: your agent's ("primary"), an agent's ("agent") or a room's ("room"), by its name and its line. */
    data class Row(val kind: String, val id: String, val name: String, val line: String)

    /** A page: its key, its name, and words it also goes by (Needs you was the Inbox until 27 November 2026). */
    data class Page(val key: String, val title: String, val aka: String? = null)

    /** What a search found, in the order it is shown. */
    data class Found(val agents: List<Row>, val rooms: List<Row>, val chats: List<Json>, val pages: List<Page>) {
        val none: Boolean get() = agents.isEmpty() && rooms.isEmpty() && chats.isEmpty() && pages.isEmpty()
    }

    private val NOTHING = Found(emptyList(), emptyList(), emptyList(), emptyList())

    /**
     * What is found for what is typed: nothing before a word is; then every row whose name and line hold each word (in any
     * case), your agent's and the agents' first, then the rooms', each in the order given (the list's, the latest first);
     * then the chats whose title or project does (ChatList.filter, the iPhone's Chats.filter); then the pages whose name,
     * or a word they also go by, does. No near-misses: a word finds what holds it.
     */
    fun of(query: String, rows: List<Row>, chats: List<Json>, pages: List<Page>): Found {
        val words = query.lowercase().split(Regex("\\s+")).filter { it.isNotEmpty() }
        if (words.isEmpty()) return NOTHING
        val holds = { text: String -> text.lowercase().let { low -> words.all { low.contains(it) } } }
        val found = rows.filter { holds("${it.name} ${it.line}") }
        return Found(
            agents = found.filter { it.kind != "room" },
            rooms = found.filter { it.kind == "room" },
            chats = ChatList.filter(chats, query),
            pages = pages.filter { holds(listOfNotNull(it.title, it.aka).joinToString(" ")) },
        )
    }
}
