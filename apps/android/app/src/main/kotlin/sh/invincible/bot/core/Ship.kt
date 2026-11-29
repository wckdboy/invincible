package sh.invincible.bot.core

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/** What came of Ship it (POST /api/team/ship), and whether a task's Ship it is offered on this phone. */
object Ship {
    /** The pull request it opened: its address, and its number where the receipt gives it. */
    data class Shipped(val url: String, val pr: Int?)

    data class Outcome(val shipped: Shipped?, val said: String)

    /** (Nothing is said of what came of it.) */
    fun outcome(@Suppress("UNUSED_PARAMETER") answer: Json): Outcome = Outcome(null, "")

    /** Refused: the node's words, as they come. */
    fun refused(message: String): String = message

    /** The tasks whose Ship it is under way on this phone, or was answered here. (Nothing is kept: offered always.) */
    class Hold {
        private val held = MutableStateFlow<Set<String>>(emptySet())
        val tasks: StateFlow<Set<String>> = held.asStateFlow()

        fun offered(@Suppress("UNUSED_PARAMETER") task: String): Boolean = true

        fun underWay(@Suppress("UNUSED_PARAMETER") task: String) {}

        fun answered(@Suppress("UNUSED_PARAMETER") task: String, @Suppress("UNUSED_PARAMETER") sent: Boolean) {}
    }
}
