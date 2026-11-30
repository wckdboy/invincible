package sh.invincible.bot.core

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.yield
import org.junit.Assert.assertEquals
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

    private class Sent(val data: String?, val cols: Int?, val rows: Int?)

    @Test
    fun whatIsTypedGoesInOrderTogetherWhileOneIsOnItsWay() = runBlocking<Unit> {
        val sent = mutableListOf<Sent>()
        val gates = ArrayDeque<CompletableDeferred<Unit>>()
        val queue = TerminalInputQueue(this, send = { data, cols, rows ->
            sent += Sent(data, cols, rows)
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
        assertEquals(80 to 24, sent[1].cols to sent[1].rows)
        gates.removeFirst().complete(Unit)
    }

    @Test
    fun aPasteGoesInPiecesNeverSplittingACharacter() = runBlocking<Unit> {
        val sent = mutableListOf<String?>()
        val queue = TerminalInputQueue(this, send = { data, _, _ -> sent += data }, failed = { throw AssertionError("nothing failed") })
        queue.type("x".repeat(TerminalInputQueue.MAX_DATA - 1) + "😀" + "y")
        repeat(4) { yield() }
        assertEquals(listOf(TerminalInputQueue.MAX_DATA - 1, 3), sent.map { it?.length })
        assertEquals("😀y", sent[1])
    }

    @Test
    fun afterARequestFailsNothingMoreIsSent() = runBlocking<Unit> {
        val sent = mutableListOf<String?>()
        val failures = mutableListOf<Exception>()
        val queue = TerminalInputQueue(this, send = { data, _, _ ->
            sent += data
            throw NodeError(404, "that terminal is gone")
        }, failed = { failures += it })
        queue.type("a")
        repeat(3) { yield() }
        queue.type("b")
        repeat(3) { yield() }
        assertEquals(listOf("a"), sent)
        assertEquals(1, failures.size)
    }

    private val signer = object : Signer {
        override val device = "c_" + "A".repeat(87)
        override fun sign(message: ByteArray) = ByteArray(64)
    }

    private fun client(node: TestNode, level: Int = 2) = NodeClient(node.origin, signer, NodePin().also { it.changeKeys = level })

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
}
