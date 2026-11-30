package sh.invincible.bot.core

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update

/**
 * What came of Ship it (POST /api/team/ship: the node's shipTeamTask), said as the node says it (the PWA's lib/ship.ts,
 * held to the vectors' ship; inv's ce0b86a8): its pull request, with its link, only where the receipt names one's
 * address; otherwise sent, with its receipt (the node marks the task sent onto its branch: TeamTask.Shipped, pull
 * false), or waiting on your word in Needs you. And whether a task's Ship it is offered on this phone: never while one
 * is under way, nor again once it was answered, as a second would send the work twice; refused, nothing went, so it may
 * be asked again. (The speed agent's find, 29 November 2026: the app said nothing of what came of it, and offered it
 * again.)
 */
object Ship {
    /** The pull request it opened: its address, and its number where the receipt gives it. */
    data class Shipped(val url: String, val pr: Int?)

    data class Outcome(val shipped: Shipped?, val said: String)

    fun outcome(answer: Json): Outcome {
        if (answer["asked"].string != null) return Outcome(null, "It waits for your word in Needs you.")
        val url = answer["url"].string?.takeIf { it.isNotEmpty() }
        val pr = answer["pr"].int
        if (url != null) return Outcome(Shipped(url, pr), if (pr != null) "Pull request #$pr opened" else "Pull request opened")
        val receipt = answer["receipt"].string?.trim().orEmpty()
        return Outcome(null, if (receipt.isNotEmpty()) "Sent. Its receipt: $receipt" else "Sent. Its receipt names no pull request.")
    }

    /** Refused, in the node's own words: nothing was sent; or where they say that it may have been, as they say it. */
    fun refused(message: String): String =
        if (message.startsWith("it may have been shipped")) "I" + message.drop(1) else "Not opened: $message"

    /** A task's line for where its work went, and its address (null where it wasn't kept: KeptTable). */
    data class Line(val text: String, val url: String?)

    /** Where a task's work went, once a ship of it went (null: none did), as the PWA's shippedLine says it (the vectors'
     * ship.marks): its pull request, or where none was named its branch, sent. */
    fun line(shipped: TeamTask.Shipped?): Line? =
        shipped?.let { Line(if (!it.pull) "Sent: its branch" else it.pr?.let { n -> "Pull request #$n" } ?: "Its pull request", it.url) }

    /** The tasks whose Ship it is under way on this phone, or was answered here (one for the app, AppModel.ships). */
    class Hold {
        private val held = MutableStateFlow<Set<String>>(emptySet())
        val tasks: StateFlow<Set<String>> = held.asStateFlow()

        fun offered(task: String): Boolean = task !in held.value

        /** Its Ship it sent: not offered again while it is under way. */
        fun underWay(task: String) = held.update { it + task }

        /** Its Ship it answered: [sent], it went (offered no more); refused, nothing went (offered again). */
        fun answered(task: String, sent: Boolean) {
            if (!sent) held.update { it - task }
        }
    }
}
