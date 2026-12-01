package sh.invincible.bot.core

/** A connected app, by its grant and the name you consented to; [approved]: when you approved its task (null: you haven't). */
data class AskingApp(val id: String, val name: String, val approved: Long? = null) {
    companion object {
        /** A task's or an approval's `app` (null: none's). One that is there at all is an app's, however little it says. */
        fun of(j: Json?): AskingApp? = (j as? Json.Obj)?.let { AskingApp(it["id"].string ?: "", it["name"].string ?: "", it["approved"].long) }
    }
}

/**
 * An ask that comes from a connected app, as every surface says it (core's app-ask.ts, quotes.ts and the web's lib/app-asks.ts,
 * held to the vectors' `appAsks`): the app first, by the name you consented to, marked as a connected app before that name (so
 * no name can push the mark out of sight, or be read past it), then what it asks and whom or what it would reach. It is never
 * said as your agent's or an agent's of yours, and your yes names the app back ([Said.echo]), which the node checks.
 */
object AppAsk {
    /** The mark beside an app's name, wherever it asks. */
    const val MARK = "Connected app"

    /** [app]: its name, quoted, as it is shown. [line]: its row's, never cut where it stands beside an answer. [note]: beside its
     * answer. [echo]: what your yes says back, its grant. */
    data class Said(val app: String, val mark: String, val line: String, val note: String, val echo: String) {
        /** What comes first, and is never cut: "Connected app “Claude”". */
        val label: String get() = "$mark $app"
    }

    /** Every character that is a quotation mark, or looks like one or a half of one, as core's quotes.ts has them (its
     * expression's own, listed: a JVM's and Android's expressions don't know the same of these). */
    private val QUOTES = listOf(
        0x22..0x22, 0x27..0x27, 0x60..0x60, 0xAB..0xAB, 0xB4..0xB4, 0xBB..0xBB, 0x2B9..0x2BD, 0x2CA..0x2CB, 0x2DD..0x2DD, 0x2EE..0x2EE, 0x2F6..0x2F6,
        0x374..0x374, 0x384..0x384, 0x55A..0x55A, 0x5F3..0x5F4, 0x7F4..0x7F5, 0x1FBD..0x1FBD, 0x1FBF..0x1FBF, 0x1FEF..0x1FEF, 0x1FFD..0x1FFE,
        0x2018..0x201F, 0x2032..0x2037, 0x2039..0x203A, 0x2057..0x2057, 0x275B..0x2760, 0x276E..0x276F, 0x2E42..0x2E42, 0x3003..0x3003, 0x300C..0x300F,
        0x301D..0x301F, 0xA78B..0xA78C, 0xFE41..0xFE44, 0xFF02..0xFF02, 0xFF07..0xFF07, 0xFF62..0xFF63, 0x1F676..0x1F678,
    )

    private fun quote(c: Int): Boolean = QUOTES.any { c in it }

    /** A name from elsewhere as it is put in quotes: it never closes them, whatever in it looks like one. Several are one. */
    private fun inQuotes(name: String): String = buildString {
        var last = false
        for (c in name.codePoints()) {
            if (!quote(c)) appendCodePoint(c) else if (!last) append('\'')
            last = quote(c)
        }
    }

    /** An app's name as it is shown: quoted (with no quote of its own), on one line, at most [max] characters. */
    fun name(name: String, max: Int = 60): String {
        val line = buildString {
            var spaced = false
            for (c in inQuotes(name)) {
                if (!JsText.space(c)) append(c) else if (!spaced) append(' ')
                spaced = JsText.space(c)
            }
        }
        val plain = JsText.trim(line).codePoints().toArray()
        val shown = if (plain.size > max) String(plain, 0, max - 1) + "…" else String(plain, 0, plain.size)
        return "“${shown.ifEmpty { "an app" }}”"
    }

    /** An app where it isn't asking just now: "connected app “Claude”". */
    fun connected(app: AskingApp): String = "connected app ${name(app.name)}"

    private fun said(app: AskingApp, asks: String, reaches: String): Said = name(app.name).let { shown ->
        Said(shown, MARK, "$MARK $shown $asks", "From an app you connected, not your agent. It reaches $reaches only if you approve it.", app.id)
    }

    /** It asks [agent] for a task; [passedOn]: the agent that passed it on, as it worked for the app. */
    fun task(app: AskingApp, agent: String, passedOn: String? = null): Said = said(app, if (passedOn.isNullOrEmpty()) "asks $agent for a task" else "asks $agent for a task, passed on by $passedOn", agent)

    /** It asks to use a connected service. */
    fun call(app: AskingApp, service: String): Said = said(app, "asks to use $service", service)

    private fun of(app: AskingApp?, assignee: String, proposedBy: String?, nameOf: (String) -> String): Said? {
        app ?: return null
        // Its own ask is proposed by `app:<grant>`; one that an agent wrote as it worked for the app, by that agent.
        val passed = proposedBy?.takeIf { it.isNotEmpty() && !it.startsWith("app:") && it != Primary.HANDLE }
        return task(app, nameOf(assignee), passed?.let(nameOf))
    }

    /** A task of an app's, as it asks (null: no app's). [nameOf]: an agent's name by its id. */
    fun of(task: TeamTask, nameOf: (String) -> String): Said? = of(task.app, task.assignee, task.proposedBy, nameOf)

    /** The same of a task as the list reads it. */
    fun of(job: Job, nameOf: (String) -> String): Said? = of(job.app, job.who, job.proposedBy, nameOf)

    /** The app that asked for an approval, by its caller where the node names none: never then your agent's (null: no app did). */
    fun asking(action: Json): AskingApp? = AskingApp.of(action["app"]) ?: OF_CALLER.matchEntire(action["by"].string ?: "")?.let { AskingApp(it.groupValues[1], "") }

    private val OF_CALLER = Regex("^arm:app\\.(.+)$")

    /** An approval an app asked for (null: no app's). [service]: the connector as it is shown. */
    fun of(action: Json, service: String): Said? = asking(action)?.let { call(it, service) }

    /** What your yes to a task says back: its app, where it is one's. */
    fun echo(task: TeamTask): String? = task.app?.id

    /** Whether a yes ("approve", "resume") opens the whole of what it asks first: an app's you never approved. */
    fun wholeFirst(task: TeamTask?, yes: String): Boolean = task?.app != null && (yes == "approve" || (yes == "resume" && task.app.approved == null))

    /** The same of an approval: an app's, and a delete's, whoever's. Anything else asks once more before it is sent. */
    fun wholeFirst(action: Json): Boolean = asking(action) != null || action["class"].string == "delete"

    /** The whole of what an app asks of a task, as it opens before your yes to it (the web's answerTask): its answers under
     * all of it. [goal]: null where it isn't kept here, and there is no yes then. [no]: the other answer. */
    data class Whole(val ask: Said, val note: String, val title: String, val goal: String?, val gates: List<String>, val budget: String?, val yes: String, val no: String)

    /** What opens before a yes ("approve", "resume", or "again": the work given again), where the whole of it does (else null). */
    fun whole(task: TeamTask, yes: String, nameOf: (String) -> String): Whole? {
        val ask = of(task, nameOf) ?: return null
        val again = yes == "again" && task.app?.approved == null
        if (!again && !wholeFirst(task, yes)) return null
        return Whole(
            ask,
            if (again) againWords(task) ?: ask.note else if (yes == "resume") "${ask.note} Resuming it approves it." else ask.note,
            task.title,
            // (Given again, it is what is sent, with what came of it last time.)
            (if (again) TaskWords.againGoal(task) else task.goal).takeIf { task.goal.isNotBlank() },
            task.gates,
            task.budgetUsd?.let { "It may spend ${dollars(it)} at your prices." },
            if (again) "Give it again" else if (yes == "resume") "Approve and resume" else "Approve",
            if (yes == "approve") "Decline" else "Cancel",
        )
    }

    /** What it may spend, to the last of it, as a yes to it needs: never rounded. */
    private fun dollars(usd: Double): String = if (!usd.isFinite()) "$$usd" else java.math.BigDecimal.valueOf(usd).stripTrailingZeros().let { "$" + it.setScale(maxOf(2, it.scale())).toPlainString() }

    /** An answer to a task as it is sent (POST /api/team/control): a yes to an app's says the app back. */
    fun control(task: TeamTask, action: String): Json.Obj = Json.obj("task" to task.id, "action" to action, "app" to echo(task).takeIf { action == "approve" || action == "resume" })

    /** An answer to an approval as it is sent (POST /api/actions/decide): a yes to an app's says the app back. */
    fun decision(action: Json, approve: Boolean, note: String? = null): Json.Obj =
        Json.obj("id" to action["id"].string, "approve" to approve, "note" to note?.ifBlank { null }, "app" to asking(action)?.id?.takeIf { approve })

    /** A yes as its button says it: "Review…" where the whole of it opens first. */
    fun yesLabel(task: TeamTask?, yes: String): String = if (wholeFirst(task, yes)) "Review…" else if (yes == "approve") "Approve" else "Resume"

    /** Said where an app's work is given again (null: no app's). */
    fun againWords(task: TeamTask): String? = task.app?.let { app ->
        "$MARK ${name(app.name)} asked for this${if (app.approved == null) ", and you haven't approved it: giving it again approves it" else ""}. It stays the app's work."
    }

    /** Who a task came from, where an app asked: "Asked by connected app “Claude”" (null: none did). */
    fun asked(task: TeamTask): String? = task.app?.let { "Asked by ${connected(it)}" }

    /** A proposal of an app's as a chat asks it, beside nobody's face (null: no app's). */
    fun proposal(task: TeamTask, nameOf: (String) -> String): String? = of(task, nameOf)?.let { "${it.line}: “${task.title}”" }
}

/**
 * What is said of an ask where a call like it may have gone through, or is being sent (core's before-words.ts, the vectors'
 * `actionBefore`): as Invincible's own line, over why whoever asks says they do. An app's or an agent's words are never in it,
 * nor it in an app's.
 */
object Before {
    /** Each of those, as an agent's `why` begins with it (kept there as it was asked, for apps from before `before`). */
    private val SAID = Regex(
        "^(?:The same call is being sent now \\(a_[A-Za-z0-9_-]+\\): see what comes of it before you approve this one\\.|" +
            "The same call was sent at [0-9-]+ [0-9:]+ UTC and nobody knows what came of it \\(a_[A-Za-z0-9_-]+\\): look before you approve it\\.|" +
            "A call of the same tool was sent at [0-9-]+ [0-9:]+ UTC and nobody knows what came of it \\(a_[A-Za-z0-9_-]+\\): look before you approve this one\\.) ?",
    )

    /** Invincible's line over an ask (null: there is nothing to say). */
    fun line(action: Json): String? = action["before"].string?.let { "Invincible: ${it.take(1).lowercase(java.util.Locale.ROOT)}${it.drop(1)}" }

    /** Why they ask, as it is shown under that line: an agent's without it, where the line says it. An app's is its own words. */
    fun why(action: Json): String? {
        val why = action["why"].string ?: return null
        if (AppAsk.asking(action) != null || action["before"].string.isNullOrEmpty()) return why
        return why.replaceFirst(SAID, "").ifEmpty { null }
    }
}
