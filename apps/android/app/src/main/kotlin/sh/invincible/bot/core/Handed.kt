package sh.invincible.bot.core

/**
 * How a task another node handed over is said to you (core's handoff-words.ts, held to the vectors' `handoffs`): which node,
 * as your fleet names it ("another node of yours" where it doesn't, never its id), and whether it came under your grant for
 * that pair or beyond it.
 */
object Handed {
    private const val BY = "node:"

    /** The node a task was handed over from, by its id, as its task records who gave it; null: it wasn't. */
    fun from(by: String?): String? = by?.takeIf { it.startsWith(BY) }?.substring(BY.length)

    /** Where it stands with you: taken at once under your grant; beyond it, waiting for you, approved, declined, or ended
     * before it was either, as far as its task says. */
    enum class State(val wire: String) { UNDER("under"), WAITS("waits"), APPROVED("approved"), DECLINED("declined"), BEYOND("beyond") }

    /** Null: no other node handed it over. */
    fun state(task: TeamTask): State? = when {
        from(task.proposedBy) == null -> if (from(task.givenBy) == null) null else State.UNDER
        task.status == "proposed" -> State.WAITS
        // (A run has a record once it ended in its agent's hands; a stopped task with none may never have been approved.)
        task.status != "stopped" || task.record != null -> State.APPROVED
        task.error?.startsWith("Declined by you") == true -> State.DECLINED
        else -> State.BEYOND
    }

    /** The name of the node that handed it over, of your fleet's ([nodes], by their ids); null: it isn't in it. */
    fun node(task: TeamTask, nodes: Map<String, String>?): String? = from(task.givenBy)?.let { nodes?.get(it) }

    /** A node as a sentence begins with it. */
    private fun beginning(node: String?): String = node ?: "Another node of yours"

    /** At its thread's head, who gave it and how; null: it wasn't handed over. */
    fun dispatch(task: TeamTask, agent: String, node: String?): String? = when (state(task)) {
        null -> null
        State.UNDER -> "${beginning(node)} handed it over under your grant, and $agent took it"
        State.WAITS -> "${beginning(node)} handed it over beyond your grant: it starts when you approve it"
        State.APPROVED -> "${beginning(node)} handed it over beyond your grant, and you approved it"
        State.DECLINED -> "${beginning(node)} handed it over beyond your grant, and you declined it"
        State.BEYOND -> "${beginning(node)} handed it over beyond your grant"
    }

    /** Over its Approve and Decline in its thread. */
    fun ask(node: String?): String = "${beginning(node)} handed this over beyond your grant. Nothing runs until you approve it."

    /** Who asks, over its title, where what waits for you is listed. */
    fun proposal(agent: String, node: String?): String = "${beginning(node)} hands over to $agent"

    /** Its agent's or its room's row in the list while it waits for you, its title as [titled] quotes it. */
    fun row(titled: String, node: String?): String = "${beginning(node)} hands over $titled"
}
