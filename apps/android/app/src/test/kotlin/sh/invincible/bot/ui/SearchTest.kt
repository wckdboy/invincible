package sh.invincible.bot.ui

import org.junit.Assert.assertEquals
import org.junit.Test
import sh.invincible.bot.core.Find

/**
 * Search finds a page by its title, and Needs you, the Inbox until 27 November 2026, by that name too, as the web's
 * palette and the iPad's and the Mac's do; and before a word is typed, no page at all (the lead's word of 29 November
 * 2026: as the iPhone's search, nothing until you type).
 */
class SearchTest {
    private fun pages(query: String) = Find.of(query, emptyList(), emptyList(), SEARCH_PAGES).pages.map { it.key }

    @Test fun needsYouIsFoundByItsOldNameTheInboxToo() {
        for (query in listOf("inbox", "inb", "box", "needs you")) assertEquals(query, listOf("p:inbox"), pages(query))
        // The old name is Needs you's alone, and a page is still found by its own.
        assertEquals(emptyList<String>(), pages("inbox").filter { it != "p:inbox" })
        assertEquals(listOf("p:agents"), pages("agent"))
        assertEquals(emptyList<String>(), pages("agents").filter { it == "p:inbox" })
    }

    @Test fun nothingTypedFindsNoPage() {
        assertEquals(emptyList<String>(), pages(""))
        assertEquals(emptyList<String>(), pages("  "))
    }
}
