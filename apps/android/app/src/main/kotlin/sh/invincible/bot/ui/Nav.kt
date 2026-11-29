package sh.invincible.bot.ui

import androidx.compose.runtime.MutableState
import androidx.compose.runtime.Stable

/**
 * Where you are, as an address, and where you came from: the list at the root (the owner's word, 28 November 2026, after
 * Grok Bot: home is a list, your agent pinned first, the other agents and rooms below; on a tablet the list is the sidebar
 * and the root shows your agent's chat beside it), then each page you opened from it. Every page the app has is one of
 * these, so anything that opens one (a tap, a notification, a link) opens it the same way: "list", "chat" (your agent's),
 * "task:<id>", "agent:<handle>", "room:<id>", "agents", "inbox", "settings", "keys", "connectors", "mac:<node>",
 * "desktop:<handle>", "terminal:<sandbox>"; an address it doesn't know opens the list. Kept across a rotation.
 */
@Stable
class Nav(private val stack: MutableState<List<String>>) {
    val top: String get() = stack.value.last()
    val depth: Int get() = stack.value.size

    /** The page under the top one (what Back returns to). */
    val under: String? get() = stack.value.getOrNull(stack.value.size - 2)

    /** Opens a page over this one (Back returns here). The same page twice in a row is opened once. */
    fun go(address: String) {
        if (top != address) stack.value = stack.value + address
    }

    /** Opens a page straight from the root (a row of the list, a notification, a link): Back returns to the list. */
    fun open(address: String) {
        stack.value = if (address == ROOT) listOf(ROOT) else listOf(ROOT, address)
    }

    /** Back: the page under this one. False at the root. */
    fun back(): Boolean {
        if (stack.value.size <= 1) return false
        stack.value = stack.value.dropLast(1)
        return true
    }

    /** Replaces the top page (a page that turns into another: a task given again opens the new one). */
    fun replace(address: String) {
        stack.value = stack.value.dropLast(1) + address
    }

    companion object {
        /** Where the app opens, and Back ends: the list (on a tablet, your agent's chat beside it). */
        const val ROOT = "list"
        fun task(id: String) = "task:$id"
        fun agent(id: String) = "agent:$id"
        fun room(id: String) = "room:$id"
    }
}
