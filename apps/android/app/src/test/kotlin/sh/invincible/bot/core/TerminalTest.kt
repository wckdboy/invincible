package sh.invincible.bot.core

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.yield
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** A terminal as the Apple app and the PWA hold one: its text, the addresses a sign-in prints, and what's typed, in order. */
class TerminalTest {
    @Test
    fun whatItShowsAsText() {
        assertEquals("hello", Terminals.plain("\u001b[1;32mhello\u001b[0m"))
        assertEquals("prompt$ ", Terminals.plain("\u001b]0;agent@vm: /work\u0007prompt$ "))
        assertEquals("ab", Terminals.plain("a\u001b[2K\u001b[1Gb"))
    }

    @Test
    fun theAddressesASignInPrints() {
        val shown = "Open this to sign in:\r\n\u001b[4mhttps://claude.ai/oauth/authorize?code=true&state=x1\u001b[0m.\r\n" +
            "or (http://localhost:3000) and ftp://elsewhere and https:// alone"
        assertEquals(listOf("https://claude.ai/oauth/authorize?code=true&state=x1", "http://localhost:3000"), Terminals.links(shown))
    }

    @Test
    fun whatIsTypedGoesInOrderTogetherWhileOneIsOnItsWay() = runBlocking<Unit> {
        val sent = mutableListOf<TerminalInput>()
        val gates = ArrayDeque<CompletableDeferred<Unit>>()
        val queue = TerminalInputQueue(this, send = {
            sent += it
            CompletableDeferred<Unit>().also { gates.addLast(it) }.await()
        }, failed = { throw AssertionError("nothing failed") })
        queue.type("ls")
        yield()
        queue.type(" -la")
        queue.resize(80, 24)
        queue.type("\r")
        yield()
        assertEquals(listOf("ls"), sent.map { it.data })
        gates.removeFirst().complete(Unit)
        yield()
        yield()
        assertEquals(" -la\r", sent[1].data)
        assertEquals(80 to 24, sent[1].size)
        assertEquals("unnumbered, to a node from before", listOf(null, null), sent.map { it.sent })
        gates.removeFirst().complete(Unit)
    }

    @Test
    fun aPasteGoesInPiecesNeverSplittingACharacter() = runBlocking<Unit> {
        val sent = mutableListOf<String?>()
        val queue = TerminalInputQueue(this, send = { sent += it.data }, failed = { throw AssertionError("nothing failed") })
        queue.type("x".repeat(TerminalInputQueue.MAX_DATA - 1) + "😀" + "y")
        repeat(4) { yield() }
        assertEquals(listOf(TerminalInputQueue.MAX_DATA - 1, 3), sent.map { it?.length })
        assertEquals("😀y", sent[1])
    }

    @Test
    fun afterARequestFailsNothingMoreIsSent() = runBlocking<Unit> {
        val sent = mutableListOf<String?>()
        val failures = mutableListOf<Exception>()
        val queue = TerminalInputQueue(this, send = {
            sent += it.data
            throw NodeError(404, "that terminal is gone")
        }, failed = { failures += it })
        queue.type("a")
        repeat(3) { yield() }
        queue.type("b")
        repeat(3) { yield() }
        assertEquals(listOf("a"), sent)
        assertEquals(1, failures.size)
    }

    // ---- typed once, though its answer is lost (core's terminal-input.ts, the vectors' `changeKeys.typed`) ----

    private val typed = Fixture.vectors["changeKeys"]["typed"]!!

    private class Answered(val how: String) : Exception(how)

    @Test
    fun whatIsTypedIsNumberedAndSentAgainAsTheVectorsHaveIt() = runBlocking<Unit> {
        val runs = typed["runs"].list
        assertTrue(runs.isNotEmpty())
        for (run in runs) {
            val answers = ArrayDeque(run.list.map { it["answer"].string!! })
            val sent = mutableListOf<Json>()
            val by = mutableSetOf<String>()
            var now = 0L
            val queue = TerminalInputQueue(
                this,
                send = {
                    val answer = answers.removeFirstOrNull() ?: "typed"
                    by += it.sent!!.by
                    sent += Json.obj("nth" to it.sent.nth, "data" to it.data, "answer" to answer)
                    if (answer != "typed") throw Answered(answer)
                },
                failed = {},
                again = TerminalInputQueue.Again(lost = { (it as Answered).how == "lost" }, now = { now }, wait = { now += it }),
            )
            for (key in listOf("a", "b", "c")) {
                queue.type(key)
                repeat(10) { yield() }
            }
            assertEquals(run.canonical(), Json.Arr(sent).canonical())
            assertTrue("one place's, for all of it: $by", by.size == 1 && ChangeKey.takes(by.single()))
        }
    }

    @Test
    fun whatIsTypedIsAsTheNodeReadsIt() {
        val input = typed["input"]!!
        val one = TerminalInput(input["data"].string, null, TerminalInput.Sent(input["sent"]["by"].string!!, input["sent"]["nth"].long!!))
        assertEquals(input.canonical(), Terminals.body(input["terminal"].string!!, one).canonical())
        assertEquals("""{"size":{"cols":80,"rows":24},"terminal":"tm_1"}""", Terminals.body("tm_1", TerminalInput(null, 80 to 24)).canonical())
    }

    @Test
    fun oneLostGoesAgainForAMinuteSoonAtFirst() = runBlocking<Unit> {
        var now = 0L
        val waits = mutableListOf<Long>()
        val sent = mutableListOf<TerminalInput.Sent?>()
        val failures = mutableListOf<Exception>()
        val queue = TerminalInputQueue(
            this,
            send = { sent += it.sent; throw Answered("lost") },
            failed = { failures += it },
            again = TerminalInputQueue.Again(lost = { true }, now = { now }, wait = { waits += it; now += it }),
        )
        queue.type("a")
        repeat(50) { yield() }
        assertEquals(listOf(500L, 1_000, 2_000, 4_000, 8_000), waits.take(5))
        assertTrue("never longer than that: $waits", waits.max() == 8_000L && waits.sum() in 60_000..68_000)
        assertEquals("the same one each time", 1, sent.toSet().size)
        assertEquals(1, failures.size)
        queue.type("b")
        repeat(10) { yield() }
        assertEquals("nothing is typed after one that never arrived", waits.size + 1, sent.size)
    }

    private val signer = object : Signer {
        override val device = "c_" + "A".repeat(87)
        override fun sign(message: ByteArray) = ByteArray(64)
    }

    private fun client(node: TestNode, level: Int = 2) = NodeClient(node.origin, signer, NodePin().also { it.changeKeys = level }, numberedWaitMs = 300)

    /** What a failure says of what was typed: lost, and sent again; or the node's word, and it ends. */
    @Test
    fun onlyWhatNobodyKnowsOfIsTypedAgain() {
        fun failure(vararg answers: (java.io.OutputStream) -> Unit): NodeError = TestNode(*answers).use { node ->
            runBlocking { runCatching { client(node).numbered("/api/terminals/input", Terminals.body("tm_1", TerminalInput("a", null))) }.exceptionOrNull() as NodeError }
        }
        assertTrue("its answer was lost", failure(TestNode.lost).answerLost)
        // (Within its own wait, the five seconds of one that is sent again, not a change's half a minute: here 0.3 s.)
        val began = System.nanoTime()
        assertTrue("nobody there", failure({ Thread.sleep(20_000) }).answerLost)
        assertTrue(System.nanoTime() - began < 10_000_000_000L)
        assertTrue("a proxy's, for a node that's away", failure(TestNode.answer("502 Bad Gateway", "<html>", "text/html")).answerLost)
        assertFalse("the node's own", failure(TestNode.answer("409 Conflict", """{"error":"something typed before this never arrived"}""")).answerLost)
        assertFalse("its word that nobody knows", failure(TestNode.answer("502 Bad Gateway", """{"error":"rack stopped answering","unknown":true}""")).answerLost)
        assertTrue("not sent, its node not proved yet: it goes once it has", NodeError.unproven().answerLost)
        assertFalse("another node's", NodeError.notYours("n_${"a".repeat(43)}").answerLost)
        val shut = java.net.ServerSocket(0, 50, java.net.InetAddress.getLoopbackAddress()).use { it.localPort }
        val never = runBlocking { runCatching { NodeClient("http://127.0.0.1:$shut", signer).numbered("/api/terminals/input", Json.obj()) }.exceptionOrNull() as NodeError }
        assertTrue("it never left", never.answerLost)
        assertFalse("and nobody is told it may have been done", never.unknown)
    }

    // ---- opened once, though its answer is lost ----

    private val none = TestNode.answer("200 OK", """{"terminals":[]}""")
    private fun opened(id: String, exit: Int? = null) = TestNode.answer("200 OK", """{"terminal":{"id":"$id","sandbox":"vm1","exitCode":${exit ?: "null"}}}""")
    private fun asks(node: TestNode) = node.taken.filter { it.path == "/api/terminals?late=1" && it.method == "POST" }.map { it.json }

    @Test
    fun aTerminalLeftAsItOpenedIsOpenedOnce() = runBlocking<Unit> {
        Once.forget()
        TestNode(none, TestNode.lost, none, opened("tm_1"), none, opened("tm_2")).use { node ->
            val c = client(node)
            val e = runCatching { Terminals.open(c, "vm1", 80 to 24) }.exceptionOrNull() as NodeError
            assertTrue(e.unknown)
            // (Turned meanwhile: it is asked for as it was, and told its size once it is watched.)
            assertEquals("tm_1", Terminals.open(c, "vm1", 120 to 40))
            assertEquals("tm_2", Terminals.open(c, "vm1", 120 to 40))
            val (first, again, next) = asks(node)
            assertTrue(ChangeKey.takes(first["key"].string!!))
            assertEquals("the same, its key and its size", first, again)
            assertNotEquals("another, once it is known what came of it", first["key"].string, next["key"].string)
            assertEquals(120, next["size"]["cols"].int)
        }
    }

    @Test
    fun theOneOpenThereIsTakenUpAndWhatWasLostIsForgotten() = runBlocking<Unit> {
        Once.forget()
        val there = TestNode.answer("200 OK", """{"terminals":[{"id":"tm_9","sandbox":"vm2","exitCode":null},{"id":"tm_0","sandbox":"vm1","exitCode":0},{"id":"tm_1","sandbox":"vm1","exitCode":null}]}""")
        TestNode(none, TestNode.lost, there, none, opened("tm_2")).use { node ->
            val c = client(node)
            runCatching { Terminals.open(c, "vm1", 80 to 24) }
            assertEquals("tm_1", Terminals.open(c, "vm1", 80 to 24))
            assertEquals("tm_2", Terminals.open(c, "vm1", 80 to 24))
            val (first, next) = asks(node)
            assertNotEquals(first["key"].string, next["key"].string)
        }
    }

    @Test
    fun oneThatEndedWhileNobodyHeardIsFollowedByAnother() = runBlocking<Unit> {
        Once.forget()
        TestNode(none, TestNode.lost, none, opened("tm_1", exit = 0), opened("tm_2")).use { node ->
            val c = client(node)
            runCatching { Terminals.open(c, "vm1", 80 to 24) }
            assertEquals("tm_2", Terminals.open(c, "vm1", 80 to 24))
            assertEquals(3, asks(node).size)
            assertNotEquals(asks(node)[1]["key"].string, asks(node)[2]["key"].string)
        }
    }

    @Test
    fun aNodeFromBeforeIsAskedForOneWithoutAKey() = runBlocking<Unit> {
        for (level in 0..1) {
            Once.forget()
            TestNode(none, opened("tm_1")).use { node ->
                assertEquals("tm_1", Terminals.open(client(node, level), "vm1", 80 to 24))
                assertEquals(Json.obj("sandbox" to "vm1", "size" to Json.obj("cols" to 80, "rows" to 24)), asks(node).single())
            }
        }
    }

    /** What the screen types is numbered wherever the node types each number once, and goes nowhere else. */
    @Test
    fun theScreenTypesThroughIt() {
        val screen = java.io.File("src/main/kotlin/sh/invincible/bot/ui/TerminalScreen.kt").readText()
        assertTrue(screen.contains("""send = { if (it.sent != null) client.numbered(TYPED, Terminals.body(opened, it)) else client.post(TYPED, Terminals.body(opened, it)) }"""))
        assertTrue(screen.contains("again = if (client.pin.numbers) TerminalInputQueue.Again(lost = { (it as? NodeError)?.answerLost == true }) else null"))
        assertEquals("the one place that names it", 1, java.io.File("src/main/kotlin").walkTopDown().filter { it.extension == "kt" }.sumOf { it.readText().split("\"/api/terminals/input\"").size - 1 })
    }
}
