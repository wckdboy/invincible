package sh.invincible.bot.core

import java.io.BufferedReader
import java.io.IOException
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.SocketTimeoutException
import java.net.URL
import java.text.SimpleDateFormat
import java.util.Locale
import java.util.TimeZone
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** What went wrong, in the node's own words where it said any. */
class NodeError(
    /** The HTTP status; 0 when nothing answered. */
    val status: Int,
    message: String,
    /** The node's clock (its Date header): a phone's clock a minute off is refused, which isn't a revoked key. */
    val serverTime: Long? = null,
    /** Nothing answered, or a proxy answered for a node that's away: try again later; it isn't a refusal. */
    val unreachable: Boolean = false,
    /** The node at this address proved to be another than the one this phone paired with (its id), or its proof failed (""): nothing more is sent there (NodePin). */
    val notYourNode: String? = null,
    /** Sent before the session's proof held (NodeSession): nothing but whoami goes until it does. */
    val unproven: Boolean = false,
    /** Refused (401) though the node knows this phone, its whoami holding: how this build signs requests is older than the node takes (NodeSession.refusal). */
    val outdated: Boolean = false,
    /** Of a change: it may have gone through. It was sent, and nobody knows what came of it (its answer was lost). It says
     * nothing of a read. */
    val unknown: Boolean = false,
    /** And it is the node itself that says so: what it passed on to another node was lost there, and a repeat of it would be
     * answered so too. */
    val unknownByNode: Boolean = false,
) : Exception(message) {
    /** Nobody knows what came of it, or it never left: what its sender numbers is sent again. The node's own word isn't that,
     * nor is a node that isn't this phone's. */
    val answerLost: Boolean get() = notYourNode == null && (unreachable || unproven || (unknown && !unknownByNode))

    companion object {
        /** Asked before the session's proof held (NodeSession): not sent, and it is asked again once the node has proved itself. */
        fun unproven(): NodeError = NodeError(0, "Waiting for the node to prove which node it is.", unproven = true)

        /** The node at this address isn't this phone's: it proved to be [other], or its proof failed (null). */
        fun notYours(other: String?): NodeError = NodeError(
            0,
            other?.let { "It proved to be another node (${it.drop(2).take(8)}), not the one this ${ThisDevice.kind} paired with." } ?: "Its proof of which node it is didn't hold.",
            notYourNode = other ?: "",
        )

        fun from(status: Int, contentType: String?, date: String?, body: ByteArray): NodeError {
            val serverTime = date?.let { runCatching { httpDate().parse(it)?.time }.getOrNull() }
            // The node always answers in JSON, so anything else is what stands between: the proxy in front of a node that's
            // away, an edge whose own time ran out (524) or that failed on its own account (520). Nothing is known of what it
            // was asked for. Not a request too large to be taken (413): whoever says it, it was refused before it was read.
            if (status != 413 && contentType?.contains("application/json", ignoreCase = true) != true) {
                val said = if (status in 502..504) "Invincible's node isn't answering ($status). It may be restarting." else "Something in front of the node answered $status."
                return NodeError(status, said, serverTime, unreachable = true, unknown = true)
            }
            val json = runCatching { Json.parse(String(body, Charsets.UTF_8)) }.getOrNull()
            val unknown = json["unknown"].bool == true
            return NodeError(status, json["error"].string ?: "The node answered $status.", serverTime, unknown = unknown, unknownByNode = unknown)
        }

        private val LATE = setOf("error", "status", "issues", "unknown")

        /** An answer that has begun can't change its status: a failure after that arrives as `{error, status}` at 200, with a
         * refused input's `issues`, or that nobody knows what came of it (`unknown`), and nothing else. */
        fun late(body: Json): NodeError? {
            val f = body.fields
            val error = f["error"].string ?: return null
            val status = f["status"].int ?: return null
            if (!LATE.containsAll(f.keys)) return null
            val unknown = f["unknown"].bool == true
            return NodeError(status, error, unknown = unknown, unknownByNode = unknown)
        }

        private fun httpDate() = SimpleDateFormat("EEE, dd MMM yyyy HH:mm:ss zzz", Locale.US).apply { timeZone = TimeZone.getTimeZone("GMT") }
    }
}

/**
 * The node this phone speaks to, as that node proved it (NodeProof), shared by every use of a client: what each request
 * signs names (RequestAuth's v2), and, once the node at its address proved to be another or its proof failed, why nothing
 * more is sent there (the slice 8 note's item 11).
 */
class NodePin(node: String? = null, proofFirst: Boolean = false) {
    /**
     * Whether what isn't whoami may be sent this session: once its proof holds (NodeSession opens it), or always where no
     * proof is asked first ([proofFirst] false: a client made to pair, which asks only whoami and its join). Nothing but
     * whoami is signed while it is shut (the rules of 27 November 2026).
     */
    private val gate = java.util.concurrent.atomic.AtomicBoolean(!proofFirst)
    val isOpen: Boolean get() = gate.get()
    fun open() = gate.set(true)
    private val pinned = java.util.concurrent.atomic.AtomicReference(node)
    private val refusal = java.util.concurrent.atomic.AtomicReference<NodeError?>(null)

    val node: String? get() = pinned.get()
    val refused: NodeError? get() = refusal.get()
    fun pin(node: String) = pinned.set(node)
    fun refuse(why: NodeError) = refusal.set(why)

    /** How much of changes' keys it takes, as its whoami said when its proof held (ChangeKey): 0, none. */
    @Volatile var changeKeys = 0

    /** Whether what goes to [path] may have a key: a node that doesn't know of one there refuses it. */
    fun takesKey(path: String): Boolean = changeKeys >= ChangeKey.from(path)

    /** Whether what is typed into a terminal may be numbered. */
    val numbers: Boolean get() = changeKeys >= ChangeKey.NUMBERED
    /** Its refusal lifted: only by a proof that holds (NodeSession's Try again), never before whoami has answered. */
    fun clear() = refusal.set(null)
}

/**
 * This phone talking to its node. Every /api request is signed with the device key over (method, path, time, nonce,
 * body hash) and the node it is for ([pin]), and sent with exactly those bytes, as the PWA's signedFetch and the Apple
 * app do. Nothing is cached, and a redirect is never followed: a signed request goes only where it was meant to go.
 * Nothing is retried either: a nonce is spent once, so a request is only ever signed afresh.
 */
class NodeClient(
    val origin: String,
    private val signer: Signer,
    val pin: NodePin = NodePin(),
    private val repeated: (String) -> Unit = {},
    /** How long the next of an answer is waited for, whatever the whole takes: the node begins one within a second, and says
     * a space every ten until it is done. */
    private val waitMs: Int = 60_000,
    /** The same for a change sent with a key, so to a node that begins every answer within a second: three of its spaces
     * missed, as the web waits. */
    private val keyedWaitMs: Int = 30_000,
    /** And for one its sender numbers and sends again itself (the web's NUMBERED_MS). */
    private val numberedWaitMs: Int = 5_000,
) {
    private val host: String = runCatching { URL(origin).host }.getOrNull() ?: "the node"

    /**
     * The request, signed for the pinned node ([named]; never for whoami's proof). Nothing but whoami is signed before the
     * session's proof holds, nor once the node at this address proved to be another; whoami is, so Try again can ask.
     */
    internal fun headers(method: String, path: String, body: ByteArray, named: Boolean = true, whoami: Boolean = false): Map<String, String> {
        if (!whoami) {
            pin.refused?.let { throw it }
            if (!pin.isOpen) throw NodeError.unproven()
        }
        return RequestAuth.headers(signer, method, path, body, node = if (named) pin.node else null)
    }

    private fun open(method: String, path: String, body: ByteArray?, readTimeoutMs: Int, named: Boolean = true, whoami: Boolean = false): HttpURLConnection {
        require(path.startsWith("/")) { "$path isn't a path on the node" }
        val signed = headers(method, path, body ?: ByteArray(0), named, whoami)
        val c = URL(origin.trimEnd('/') + path).openConnection() as HttpURLConnection
        c.requestMethod = method
        c.instanceFollowRedirects = false
        c.useCaches = false
        c.connectTimeout = 15_000
        c.readTimeout = readTimeoutMs
        for ((name, value) in signed) c.setRequestProperty(name, value)
        c.setRequestProperty(RequestAuth.ZONE, java.util.TimeZone.getDefault().id)
        if (body != null) {
            c.doOutput = true
            c.setRequestProperty("content-type", "application/json")
            c.setFixedLengthStreamingMode(body.size)
            // (Connected first: what couldn't be was never sent, and isn't said to have maybe gone through.)
            try {
                c.connect()
            } catch (e: IOException) {
                throw NotSent(e)
            }
            c.outputStream.use { it.write(body) }
        }
        return c
    }

    /** Nothing answered before any of it was sent. */
    private class NotSent(override val cause: IOException) : IOException(cause)

    /** The node couldn't be reached, in words: never the network library's own text, which names its classes and objects. */
    private fun unreachable(e: IOException): NodeError = NodeError(
        0,
        when ((e as? NotSent)?.cause ?: e) {
            is SocketTimeoutException -> "No answer from $host in time."
            is java.net.ConnectException -> "Nothing answers at $host. Is the node running?"
            is java.net.UnknownHostException -> "$host can't be found from this ${ThisDevice.kind}. Is it on your tailnet?"
            is javax.net.ssl.SSLException -> "$host's certificate wasn't accepted."
            else -> "Lost the connection to $host."
        },
        unreachable = true,
        unknown = e !is NotSent,
    )

    /** The connection went under what was read from it: the network's doing, unless whoever read it has gone, which ends it
     * as any cancelled work ends (its closing is how the read was ended: closeOnCancel), and is nothing to say. */
    private suspend fun lost(e: IOException): NodeError {
        currentCoroutineContext().ensureActive()
        return unreachable(e)
    }

    private suspend fun send(method: String, path: String, body: Json?, named: Boolean = true, whoami: Boolean = false, wait: Int = waitMs): Json = withContext(Dispatchers.IO) {
        val bytes = body?.text()?.toByteArray(Charsets.UTF_8)
        val c = try {
            // (Whoami's proof is asked as it always was, of any node however old.)
            open(method, if (whoami) path else RequestAuth.readsLate(path), bytes, wait, named, whoami)
        } catch (e: IOException) {
            throw unreachable(e)
        }
        try {
            val status = c.responseCode
            val stream = if (status in 200..299) c.inputStream else c.errorStream
            val data = stream?.use { it.readBytes() } ?: ByteArray(0)
            if (status !in 200..299) throw NodeError.from(status, c.getHeaderField("content-type"), c.getHeaderField("date"), data)
            val json = if (data.isEmpty()) Json.Obj(emptyMap()) else try {
                Json.parse(String(data, Charsets.UTF_8))
            } catch (e: JsonError) {
                throw NodeError(200, "The node's answer wasn't what this app reads (${e.message}).", unknown = true)
            }
            NodeError.late(json)?.let { throw it }
            json
        } catch (e: IOException) {
            throw lost(e)
        } finally {
            c.disconnect()
        }
    }

    suspend fun get(path: String): Json = send("GET", path, null)

    /** Whoami, asked with [challenge], which the node answers with its proof of which node it is (NodeProof): signed for no node, as whoami's always is taken, so another node at this address still says which it is. */
    suspend fun provenWhoami(challenge: String): Json = send("GET", "/api/whoami?challenge=$challenge", null, named = false, whoami = true)

    suspend fun post(path: String, body: Json): Json = send("POST", path, body)

    /**
     * A change that isn't safe to repeat, sent with a key so that it happens once however often it is sent ([Once], its
     * place's), to a node that takes one; to one from before, without, as ever. One whose answer was lost is held, and
     * fails as one that may have gone through. A repeat that was answered with what the first had done says when
     * ([repeated]), wherever it was sent from.
     */
    suspend fun once(one: Once, path: String, body: Json.Obj): Json {
        val sent = one.begin(path, body)
        val keyed = pin.takesKey(path)
        // (Called off on its way, it may have gone through too.)
        var lost = true
        try {
            val said = send("POST", path, if (keyed) sent.keyed else sent.body, wait = if (keyed) minOf(keyedWaitMs, waitMs) else waitMs)
            lost = false
            ChangeKey.alreadyDone(said)?.let(repeated)
            return said
        } catch (e: NodeError) {
            lost = e.unknown && !e.unknownByNode
            throw changeFailed(e, keyed)
        } finally {
            one.end(sent, lost)
        }
    }

    /**
     * A change its sender numbers and sends again itself, so that it happens once (what is typed into a terminal): a failure
     * is as it came, and soon ([numberedWaitMs]), since sending it again is safe. [answerLost] says whether to.
     */
    suspend fun numbered(path: String, body: Json): Json = send("POST", path, body, wait = minOf(numberedWaitMs, waitMs))

    /** A change that failed, as its place is told it: one nobody knows the outcome of, that it may have gone through. */
    private fun changeFailed(e: NodeError, keyed: Boolean): NodeError =
        if (e.unknown) NodeError(e.status, Unknown.said(e.message ?: "", keyed, e.unknownByNode), e.serverTime, e.unreachable, unknown = true, unknownByNode = e.unknownByNode) else e

    /**
     * A GET answered with server-sent events that stays open (the live stream, GET /api/live): `alive` on every line it
     * sends, its beats included, and `event` for each payload. Returns when it ends, and throws as [get] does. Its beats
     * are watched by whoever opened it (LiveLink), which closes it with what `opened` is handed, at once, from any thread
     * (a read blocked on a dead link ends only when its connection is closed). A minute without a line ends it too: a
     * backstop only, as a node beats every 1.5 s (an older one every 15).
     */
    suspend fun stream(path: String, opened: (close: () -> Unit) -> Unit, alive: () -> Unit, event: (Json) -> Unit) =
        sse("GET", path, null, 60_000, alive, opened).collect { event(it) }

    /**
     * A POST answered with server-sent events (the primary's chat): each payload as it arrives, and `alive` on every line
     * (its beats included: a turn's stream beats as the live stream does, so a silent one can be told). Ending the
     * collection ends the watching and nothing else: a turn the node owns runs on to its end, and can be attached to again.
     */
    fun events(path: String, body: Json, alive: () -> Unit = {}): Flow<Json> = sse("POST", path, body.text().toByteArray(Charsets.UTF_8), 120_000, alive)

    /**
     * A message to your agent, with its key ([once]'s): its turn's events, from its start; sent again after its answer was
     * lost, the same turn's. Its first event says that it was taken; ended before one, it may have gone through, and is held.
     */
    fun chat(one: Once, body: Json.Obj, alive: () -> Unit = {}): Flow<Json> = flow {
        val sent = one.begin(CHAT, body)
        val keyed = pin.takesKey(CHAT)
        var told = false
        fun tell(lost: Boolean) {
            if (!told) one.end(sent, lost)
            told = true
        }
        try {
            events(CHAT, if (keyed) sent.keyed else sent.body, alive).collect { event ->
                tell(lost = false)
                emit(event)
            }
            if (!told) throw NodeError(0, "$host stopped answering.", unreachable = true, unknown = true)
        } catch (e: NodeError) {
            if (told) throw e
            tell(lost = e.unknown && !e.unknownByNode)
            throw changeFailed(e, keyed)
        } finally {
            // (Left before a word of it came: it may have gone through, and stays the same message.)
            tell(lost = true)
        }
    }

    /**
     * An agent's desktop as you watch it (POST /api/team/desktop/stream): its frames, each whole as its last byte comes
     * ([DesktopFrames]), at most [DesktopStream.BEHIND] of them waiting to be decoded (past that it ends with
     * [DesktopStream.Behind]). Ending the collection ends the watching: the node ends the VM's encoder when its last
     * watcher goes. The node's beats keep it within the read timeout while the screen is still.
     */
    fun frames(path: String, body: Json): Flow<DesktopFrame> = DesktopStream.bounded(framesAsTheyCome(path, body))

    private fun framesAsTheyCome(path: String, body: Json): Flow<DesktopFrame> = flow {
        val c = try {
            open("POST", path, body.text().toByteArray(Charsets.UTF_8), 60_000)
        } catch (e: IOException) {
            throw unreachable(e)
        }
        // (A connection's own close does nothing before it connects: one asked before then is kept, and holds after.)
        val shut = java.util.concurrent.atomic.AtomicBoolean(false)
        // Closing the connection is how a blocked read ends when the collector goes: at once, as it is cancelled.
        val watching = closeOnCancel {
            shut.set(true)
            c.disconnect()
        }
        try {
            val status = c.responseCode
            if (shut.get()) throw IOException("closed")
            if (status !in 200..299) {
                val said = c.errorStream?.use { it.readBytes() } ?: ByteArray(0)
                throw NodeError.from(status, c.getHeaderField("content-type"), c.getHeaderField("date"), said)
            }
            val frames = DesktopFrames()
            val chunk = ByteArray(64 * 1024)
            c.inputStream.use { input ->
                while (true) {
                    val n = input.read(chunk)
                    if (n < 0) break
                    if (shut.get()) throw IOException("closed")
                    for (frame in frames.push(chunk, 0, n)) emit(frame)
                }
            }
        } catch (e: IOException) {
            throw lost(e)
        } finally {
            watching.cancel()
            c.disconnect()
        }
    }.flowOn(Dispatchers.IO)

    /** A request answered with server-sent events: each `data:` payload as it arrives, and `alive` on every line; `opened`
     * is handed how to close it, from any thread. */
    private fun sse(method: String, path: String, bytes: ByteArray?, readTimeoutMs: Int, alive: () -> Unit, opened: (close: () -> Unit) -> Unit = {}): Flow<Json> = flow {
        val c = try {
            open(method, path, bytes, readTimeoutMs)
        } catch (e: IOException) {
            throw unreachable(e)
        }
        // (A connection's own close does nothing before it connects: one asked before then is kept, and holds after.)
        val shut = java.util.concurrent.atomic.AtomicBoolean(false)
        val close = {
            shut.set(true)
            c.disconnect()
        }
        opened(close)
        // Closing the connection is how a blocked read ends when the collector goes: at once, as it is cancelled.
        val watching = closeOnCancel(close)
        try {
            val status = c.responseCode
            if (shut.get()) throw IOException("closed")
            if (status !in 200..299) {
                val said = c.errorStream?.use { it.readBytes() } ?: ByteArray(0)
                throw NodeError.from(status, c.getHeaderField("content-type"), c.getHeaderField("date"), said)
            }
            val reader = BufferedReader(InputStreamReader(c.inputStream, Charsets.UTF_8))
            val block = ArrayList<String>()
            while (true) {
                val line = reader.readLine() ?: break
                if (shut.get()) throw IOException("closed")
                alive()
                if (line.isEmpty()) {
                    for (payload in block) runCatching { Json.parse(payload) }.getOrNull()?.let { emit(it) }
                    block.clear()
                } else if (line.startsWith("data:")) {
                    block += line.substring(5).trimStart()
                }
            }
        } catch (e: IOException) {
            throw lost(e)
        } finally {
            watching.cancel()
            c.disconnect()
        }
    }.flowOn(Dispatchers.IO)
}

internal const val CHAT = "/api/chat"

/**
 * Calls `close` as soon as the coroutine it is called in is cancelled, or at once if it already is. A read blocked on a
 * connection holds its thread, and cancelling alone never ends it (a coroutine completes, and its completion handlers run,
 * only once the read returns): a stream that went silent on a dead link would hang there, unnoticed, until the socket gave
 * up. Begun undispatched: a watch launched as usual can be cancelled before it ever runs, and then its `finally` never does.
 */
internal suspend fun closeOnCancel(close: () -> Unit): Job =
    CoroutineScope(currentCoroutineContext()).launch(Dispatchers.IO, start = CoroutineStart.UNDISPATCHED) {
        try {
            awaitCancellation()
        } finally {
            close()
        }
    }
