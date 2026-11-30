package sh.invincible.bot.core

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/*
 * A terminal in a sandbox on your node (an agent's VM), as the Apple app's Terminal.swift and the PWA hold one: what is
 * typed, sent in order (core's terminal-input.ts), what it shows as text, and the addresses a sign-in prints, picked
 * out so a phone can open them.
 */

object Terminals {
    // Colours, moves, titles: the escape sequences a terminal acts on, taken out.
    private val ESCAPES = Regex("\u001b\\][^\u0007\u001b]*(\u0007|\u001b\\\\)|\u001b\\[[0-9;?]*[ -/]*[@-~]|\u001b[()][0-9A-Za-z]|\u001b[=>78]")
    private val LINK = Regex("https?://[^\\s\"'<>`]+")

    /**
     * The terminal in [sandbox]: the one open there, else one opened at [size] (columns, rows), once however often it is asked
     * for: one left as it opened, or whose answer was lost, is asked for again as it was. Null: the node said none.
     */
    suspend fun open(client: NodeClient, sandbox: String, size: Pair<Int, Int>): String? {
        val one = Once.at("terminal $sandbox")
        val open = client.get("/api/terminals")["terminals"].list.firstOrNull { it["sandbox"].string == sandbox && it["exitCode"].int == null }
        if (open != null) {
            one.edited()
            return open["id"].string
        }
        // (Its size is told it once it is watched.)
        suspend fun ask(): Json? = client.once(one, "/api/terminals", one.lostWhere { true }?.body ?: Json.obj("sandbox" to sandbox, "size" to Json.obj("cols" to size.first, "rows" to size.second)))["terminal"]
        val opened = ask()
        // (That one has ended since: this is another.)
        return (if (opened["exitCode"].int != null) ask() else opened)["id"].string
    }

    /** What is typed into [terminal], as the node takes it. */
    fun body(terminal: String, input: TerminalInput): Json.Obj = Json.obj(
        "terminal" to terminal,
        "data" to input.data,
        "size" to input.size?.let { (cols, rows) -> Json.obj("cols" to cols, "rows" to rows) },
        "sent" to input.sent?.let { Json.obj("by" to it.by, "nth" to it.nth) },
    )

    /** What a terminal shows, as text. */
    fun plain(text: String): String = text.replace(ESCAPES, "")

    /** The web addresses in what a terminal showed, in order: a sign-in's page to open on the phone. */
    fun links(text: String): List<String> = LINK.findAll(plain(text)).mapNotNull { found ->
        val address = found.value.trimEnd('.', ',', ';', ':', ')', ']', '}')
        val uri = runCatching { java.net.URI(address) }.getOrNull()
        address.takeIf { uri != null && (uri.scheme == "https" || uri.scheme == "http") && !uri.host.isNullOrEmpty() }
    }.toList()
}

/** What one request types into a terminal: keys, its size now, or both; and which of its sender's it is ([Sent]). */
class TerminalInput(val data: String?, val size: Pair<Int, Int>?, val sent: Sent? = null) {
    /** Whose it is (made for one terminal's typing in one place, as a change's key is) and which of theirs, from 1: the node
     * types each once, in its order. */
    data class Sent(val by: String, val nth: Long)
}

/**
 * What is typed into a terminal, sent in order (core's `inputQueue`): one request at a time, and what is typed (or a new
 * size) while one is on its way goes next, together, the latest size only. A request that fails is told, and nothing
 * more is sent after it. A paste larger than one request goes in pieces, in order, never splitting a character.
 *
 * One whose answer was lost may have been typed. Where the node types each number once ([again]), each is numbered, and one
 * that is lost goes again as it was: half a second on, then twice as long each time, for a minute.
 */
class TerminalInputQueue(
    private val scope: CoroutineScope,
    private val send: suspend (TerminalInput) -> Unit,
    private val failed: (Exception) -> Unit,
    private val again: Again? = null,
) {
    /** Which failures are sent again, and the clock they are sent by. */
    class Again(val lost: (Exception) -> Boolean, val now: () -> Long = System::currentTimeMillis, val wait: suspend (Long) -> Unit = { delay(it) })

    private val by = if (again != null) ChangeKey.make() else ""
    private var nth = 0L
    private val typed = StringBuilder()
    private var size: Pair<Int, Int>? = null
    private var sending = false
    private var broken = false

    fun type(data: String) {
        typed.append(data)
        flush()
    }

    fun resize(cols: Int, rows: Int) {
        size = cols to rows
        flush()
    }

    /** Sent until what came of it is known. */
    private suspend fun sendOne(input: TerminalInput) {
        if (again == null) return send(input)
        val until = again.now() + AGAIN_MS
        var ms = FIRST_WAIT_MS
        while (true) {
            try {
                return send(input)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (!again.lost(e) || again.now() >= until) throw e
            }
            again.wait(ms)
            ms = minOf(ms * 2, LONGEST_WAIT_MS)
        }
    }

    private fun flush() {
        if (broken || sending || (typed.isEmpty() && size == null)) return
        // A piece ends at the last whole character within the limit, counted in UTF-16 units as the node counts them.
        var end = 0
        while (end < typed.length) {
            val next = end + Character.charCount(Character.codePointAt(typed, end))
            if (next > MAX_DATA) break
            end = next
        }
        val piece = typed.substring(0, end)
        typed.delete(0, end)
        val input = TerminalInput(piece.ifEmpty { null }, size, if (again != null) TerminalInput.Sent(by, ++nth) else null)
        size = null
        sending = true
        scope.launch {
            try {
                sendOne(input)
                sending = false
                flush()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                sending = false
                broken = true
                failed(e)
            }
        }
    }

    companion object {
        /** The most one request carries (the route's limit). */
        const val MAX_DATA = 65_536

        private const val AGAIN_MS = 60_000L
        private const val FIRST_WAIT_MS = 500L
        private const val LONGEST_WAIT_MS = 8_000L
    }
}
