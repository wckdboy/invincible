package sh.invincible.bot.core

import java.security.SecureRandom
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle

/**
 * A change that happens once, however often it is sent (core's change-key.ts, held to the vectors' `changeKeys`): a change
 * that isn't safe to repeat goes with a key made for it alone, and while nobody knows what came of it, sending it again
 * sends the same key, which the node answers with what came of the first.
 */
object ChangeKey {
    /** What this app sends keys by, of what a node says it takes in whoami (`changeKeys`): 1, with a message, a task, a steer,
     * a loop's run, a connector's call and a kept artifact; 2, also with a memory, an idea, an outcome, and with what is asked
     * of a sandbox, and what is typed into a terminal may be numbered. A node refuses an input with a key it doesn't know of. */
    const val READ = 2

    /** The routes a node takes a key with from 2 on; any other that takes one, from 1. */
    private val SINCE_2 = setOf("/api/team/outcomes", "/api/memories", "/api/archive/ideas", "/api/sandboxes", "/api/sandboxes/exec", "/api/terminals")

    /** How much a node must say it takes for what goes to [path] to have a key. */
    fun from(path: String): Int = if (path in SINCE_2) 2 else 1

    /** How much it must say for what is typed into a terminal to be numbered. */
    const val NUMBERED = 2

    private val SHAPE = Regex("^[A-Za-z0-9_-]{22}$")
    private val random = SecureRandom()

    /** 128 random bits, base64url. */
    fun make(): String = Base64Url.encode(ByteArray(16).also { random.nextBytes(it) })

    fun takes(key: String): Boolean = SHAPE.matches(key)

    /** How much of it the node whose whoami this is takes: 0, one from before, which takes no key. */
    fun levelOf(who: Json?): Int = who["changeKeys"].int ?: 0

    /** Whether an answer says what came of a change: the node's own does, whatever it is; no answer, or what something on
     * the way says for a node that isn't answering, doesn't. */
    fun outcomeKnown(status: Int, byNode: Boolean): Boolean = status != 0 && byNode

    /** What a repeat's answer says of itself: when what it answers with was done, and that nothing was done again ("Already
     * done at 14:02", the web's alreadyDone); null: it was done just now. */
    fun alreadyDone(answer: Json?, zone: ZoneId = ZoneId.systemDefault()): String? =
        answer["repeated"]["at"].long?.let { "Already done at ${DateTimeFormatter.ofLocalizedTime(FormatStyle.SHORT).withZone(zone).format(Instant.ofEpochMilli(it))}" }
}

/**
 * A place's changes that happen once (the web's lib/once.ts): one of these belongs to each place that sends one (a message
 * box, a dialog). Each thing sent has a key of its own; one whose answer was lost is held, and sending the same thing again
 * sends it as it was, its key and all (NodeClient.once). It is held for [HELD_MS], and let go of as soon as its words are
 * edited: after that the same words are another change, as they are once the node has said what came of it.
 */
class Once(private val now: () -> Long = System::currentTimeMillis) {
    /** A change as it was sent. */
    class Sent(val path: String, val body: Json.Obj, val key: String) {
        val keyed: Json.Obj get() = Json.Obj(LinkedHashMap(body.fields).apply { put("key", Json.Str(key)) })
    }

    private class Lost(val sent: Sent, val at: Long)

    private val lost = ArrayList<Lost>()

    private fun held(): List<Lost> {
        val at = now()
        lost.removeAll { at - it.at >= HELD_MS }
        return lost
    }

    /** Sends this: with the key it was sent with before, where its answer was lost; else with its own. Its [end] is told. */
    @Synchronized fun begin(path: String, body: Json.Obj): Sent {
        val again = held().firstOrNull { it.sent.path == path && it.sent.body == body } ?: return Sent(path, body, ChangeKey.make())
        lost.remove(again)
        return again.sent
    }

    /** What came of it: known, or [lost] (it may have gone through), which is when it is held. */
    @Synchronized fun end(sent: Sent, lost: Boolean) {
        if (lost) this.lost += Lost(sent, now())
    }

    /** What was lost here and is still held, that [found]: sent again where it went first, whatever would be chosen now (a
     * steer of a turn that has ended since, say, which as a new message would be a second one). */
    @Synchronized fun lostWhere(found: (Json.Obj) -> Boolean): Sent? = held().firstOrNull { found(it.sent.body) }?.sent

    /** The held change that said these words (a message's or a steer's, or a task's goal). */
    fun lostWith(words: String): Sent? = lostWhere { it["text"].string == words || it["goal"].string == words }

    /** Its words were edited, or cleared: what is sent next is another change. */
    @Synchronized fun edited() = lost.clear()

    companion object {
        /** How long a change whose answer was lost is held: long enough to press again, too short for a later, separate one. */
        const val HELD_MS = 5 * 60_000L

        private val places = HashMap<String, Once>()

        /** The one of a place that may be left and come back to with the same words in it (a room's message box, by its room). */
        @Synchronized fun at(place: String): Once = places.getOrPut(place) { Once() }

        /** Another node, or the same paired anew: what was lost on its way to the one before is nothing to it. */
        @Synchronized fun forget() = places.clear()
    }
}

/** The words for a change whose outcome nobody knows: it was sent, its answer was lost (the web's lib/unknown.ts). */
object Unknown {
    const val MAY_HAVE = "so it may have gone through"

    /** Why a message's answer was lost, where its stream went quiet before a word of it. */
    const val QUIET = "The link to your node went quiet"

    /** [why] its answer was lost, that it may have gone through, and what to do: [keyed], it is held to be sent as it was;
     * [byNode], the node says itself that it doesn't know (it was passed on, and lost there), and its key is done with. */
    fun said(why: String, keyed: Boolean, byNode: Boolean): String {
        val first = why.split(", $MAY_HAVE", ". ").first().trimEnd('.')
        val then = if (keyed && !byNode) "Sending the same again in the next five minutes won't do it twice." else "Look before you do it again."
        return "$first, $MAY_HAVE. $then"
    }

    /** A failure as a place shows it, its own [title] giving way where it would say what nobody knows. */
    fun titled(title: String, e: NodeError): Pair<String, String> {
        val said = e.message ?: ""
        return if (e.unknown) "It may have gone through" to said.replace(", $MAY_HAVE", "") else title to said
    }
}
