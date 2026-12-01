package sh.invincible.bot.core

/*
 * A receipt: after a ship or an approval, one card saying what was done, by whom, with what proof and at what cost
 * (the PWA's lib/receipt.ts; DESIGN.md "The receipt"). Pure (no Android), held byte for byte to the vectors' `receipts`
 * section (ships, marks, actions) by ReceiptsVectorsTest.
 */

object Receipts {
    data class Row(
        val label: String,
        val value: String,
        /** A machine value (a repository, a machine's status line): rendered in mono (DESIGN.md, Type). */
        val tech: Boolean,
    )

    data class Link(val url: String, val text: String)

    data class Receipt(
        /** What was done: "Pull request #128", "Its pull request", "Sent: its branch", "Sent", "Failed". */
        val title: String,
        val passed: Boolean,
        /** What it was, in a line: "Restore the last workspace", "github.create_pull_request → acme/polykrom". */
        val line: String?,
        val rows: List<Row>,
        val link: Link?,
    )

    /** owner/repo from a pull request's or a branch's address on GitHub (null: elsewhere). */
    private val REPO_OF = Regex("^https://github\\.com/([A-Za-z0-9][A-Za-z0-9_.-]*/[A-Za-z0-9][A-Za-z0-9_.-]*)/(pull/\\d+|tree/)")

    private fun repoOf(url: String?): String? = url?.let { REPO_OF.find(it)?.groupValues?.get(1) }

    /**
     * What a shipped task cost, as its receipt says it: the figure at your prices against its budget where its calls'
     * spend is known; else what isn't known yet beside its budget ("not counted yet · budget $3.00"; "no price yet" for
     * a model you have no price for), never "spend unknown of $3.00"; then how long it ran.
     */
    fun receiptCost(task: TeamTask, prices: Map<String, Price>): String {
        val budget = task.budgetUsd?.let(Usage::money)
        val record = task.record ?: return listOfNotNull("not counted yet", budget?.let { "budget $it" }).joinToString(" · ")
        val total = Spend.total(record.spent)
        val cost = Spend.costOf(record.spent, prices)
        val known = total.calls > 0.0 && total.unknown < total.calls && cost.unpriced.isEmpty()
        val money = when {
            total.calls == 0.0 -> "no model calls"
            total.unknown == total.calls -> "not counted yet"
            cost.unpriced.isNotEmpty() -> "no price yet"
            else -> "${Spend.boundWord(!cost.complete, cost.atMost)}${Usage.money(cost.usd)}${budget?.let { " of $it" } ?: ""}"
        }
        val ran = record.endedAt - record.startedAt
        return listOfNotNull(
            money,
            if (!known && budget != null) "budget $budget" else null,
            if (ran >= 500L) Steps.workedFor(ran) else null,
        ).joinToString(" · ")
    }

    /**
     * A task's work shipped as a pull request or branch: where it went, whose work it was, its proof, what it cost
     * (where your prices are known: null, not yet) and its repository. Null: not shipped.
     */
    fun shipReceipt(task: TeamTask, agent: String, prices: Map<String, Price>?): Receipt? {
        val shipped = task.shipped ?: return null
        val went = Ship.line(shipped) ?: return null
        val proof = Steps.proofLine(task)
        val cost = prices?.let { receiptCost(task, it) } ?: ""
        val repo = repoOf(shipped.url)
        val rows = buildList {
            add(Row("Work", "${agent}'s", false))
            if (!proof.isNullOrEmpty()) add(Row("Proof", proof, false))
            if (cost.isNotEmpty()) add(Row("Cost", cost, false))
            if (!repo.isNullOrEmpty()) add(Row("Where", repo, true))
        }
        val link = went.url?.let { Link(it, if (!shipped.pull) "Open its branch" else "Open pull request") }
        return Receipt(
            title = went.text,
            passed = true,
            line = task.title,
            rows = rows,
            link = link,
        )
    }

    /** Who asked for an action, as a person says it: an agent by its name, a loop, a run, an arm or a node of yours by
     * theirs, else your agent. */
    private fun askedBy(by: String, agent: (String) -> String?): String {
        Roster.agentOfCaller(by)?.let { return agent(it) ?: it }
        val colon = by.indexOf(':')
        val kind = if (colon >= 0) by.substring(0, colon) else by
        val who = if (colon >= 0) by.substring(colon + 1) else ""
        val words = mapOf("loop" to "the loop", "run" to "the run", "arm" to "the arm", "node" to "the node")
        val label = words[kind]
        return if (label != null && who.isNotEmpty()) "$label $who" else "your agent"
    }

    /**
     * An approval that was sent (or failed): what it did and to what, who asked, who approved it, the first line of its
     * receipt as proof, and what you said with your answer. Null: not sent (waiting, declined, expired, lapsed, or
     * approved and on its way).
     */
    fun actionReceipt(
        action: Json,
        deviceName: (String) -> String? = { null },
        agentName: (String) -> String? = { null },
    ): Receipt? {
        val state = action["state"].string ?: return null
        if (state != "done" && state != "failed") return null
        val orderLabel = action["order"]["label"].string
        val self = action["self"].bool == true
        val decidedVia = action["decidedVia"].string
        val viaName = decidedVia?.takeIf { it.isNotEmpty() }?.let(deviceName)
        val approved = when {
            !orderLabel.isNullOrEmpty() -> "by your standing order “$orderLabel”"
            self -> "by your agent itself, as its to approve"
            !viaName.isNullOrEmpty() -> "by you, from $viaName"
            else -> "by you"
        }
        val proof = (action["receipt"].string ?: "").split("\n").map(JsText::trim).firstOrNull { it.isNotEmpty() } ?: ""
        val note = action["note"].string?.takeIf { it.isNotEmpty() }
        // Its outcome unknown, it is neither sent nor failed: it may have gone through, and says why nobody knows.
        val unknown = action["outcome"].string == "unknown"
        val rows = buildList {
            add(Row("Asked by", AppAsk.asking(action)?.let(AppAsk::connected) ?: askedBy(action["by"].string ?: "", agentName), false))
            add(Row("Approved", approved, false))
            if (proof.isNotEmpty()) add(if (unknown) Row("Why", proof.removePrefix("outcome unknown: ").take(200), false) else Row("Proof", proof.take(200), true))
            if (note != null) add(Row("Said", note, false))
        }
        return Receipt(
            title = if (state == "done") "Sent" else if (unknown) "It may have gone through" else "Failed",
            passed = state == "done",
            line = "${action["connector"].string ?: ""}.${action["tool"].string ?: ""} → ${action["target"].string ?: ""}",
            rows = rows,
            link = null,
        )
    }
}
