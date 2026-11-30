package sh.invincible.bot.core

import java.io.File
import java.net.ServerSocket
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * A change sent again after its answer was lost happens once (core's change-key.ts, the web's lib/once.ts, the vectors'
 * `changeKeys`): its key, how long it is held, and what goes to the node, over a real connection.
 */
class OnceTest {
    private val v = Fixture.vectors["changeKeys"]!!
    private val routes = v["routes"].list
    private val signer = object : Signer {
        override val device = "c_" + "A".repeat(87)
        override fun sign(message: ByteArray) = ByteArray(64)
    }

    private fun client(node: TestNode, level: Int = ChangeKey.READ, repeated: (String) -> Unit = {}) =
        NodeClient(node.origin, signer, NodePin().also { it.changeKeys = level }, repeated)

    private fun failed(block: suspend () -> Unit): NodeError = runBlocking { runCatching { block() }.exceptionOrNull() as NodeError }

    private val said = Json.obj("room" to "forge", "text" to "Please look at the importer.")
    private val messages = "/api/team/messages"
    private fun key(taken: Taken) = taken.json["key"].string

    /** The first two requests [node] took were one change, sent twice; or two. */
    private fun assertOneChange(node: TestNode, why: String = "") {
        assertTrue("$why: it went with a key", ChangeKey.takes(key(node.taken[0]) ?: ""))
        assertEquals(why, key(node.taken[0]), key(node.taken[1]))
    }

    private fun assertTwoChanges(node: TestNode) {
        for (sent in node.taken.take(2)) assertTrue("it went with a key", ChangeKey.takes(key(sent) ?: ""))
        assertNotEquals(key(node.taken[0]), key(node.taken[1]))
    }

    // ---- its key ----

    @Test fun aKeyIsWhatTheNodeTakes() {
        for (k in v["keys"].list) assertEquals(k["key"].string, k["takes"].bool, ChangeKey.takes(k["key"].string!!))
        val made = List(50) { ChangeKey.make() }
        assertTrue(made.all(ChangeKey::takes))
        assertEquals("each its change's alone", 50, made.toSet().size)
    }

    @Test fun howMuchANodeTakesIsWhatItSays() {
        assertEquals(v["read"].int, ChangeKey.READ)
        for (level in 0..ChangeKey.READ + 1) assertEquals(level, ChangeKey.levelOf(Json.obj("changeKeys" to level)))
        for (older in listOf(Json.obj(), Json.obj("changeKeys" to "1"), Json.obj("changeKeys" to true), Json.Null, null)) assertEquals(0, ChangeKey.levelOf(older))
    }

    /** A route's key goes only to a node that takes one there, by what it says it takes: each of the vectors' routes, to each. */
    @Test fun aRoutesKeyGoesOnlyToANodeThatTakesOneThere() {
        val levels = routes.map { it["from"].int!! }.toSet()
        assertTrue("the vectors have routes of more than one level: $levels", levels.size > 1 && levels.max() == ChangeKey.READ)
        for (route in routes) {
            val path = route["path"].string!!
            val from = route["from"].int!!
            assertEquals(path, from, ChangeKey.from(path))
            val body = Json.Obj(route["body"]!!.fields - "key")
            for (level in 0..ChangeKey.READ + 1) TestNode(TestNode.answer("200 OK", "{}")).use { node ->
                runBlocking { client(node, level).once(Once(), path, body) }
                val sent = node.taken.single().json
                assertEquals("$path, to a node of $level", level >= from, sent["key"].string?.let(ChangeKey::takes) ?: false)
                assertEquals("$path, to a node of $level, and nothing else of it", body, Json.Obj(sent.fields - "key"))
            }
        }
    }

    @Test fun aChangeANodeTakesNoKeyForIsSaidToBeLookedAt() {
        val route = routes.first { it["from"].int == 2 }
        TestNode(TestNode.lost).use { node ->
            val e = failed { client(node, level = 1).once(Once(), route["path"].string!!, Json.Obj(route["body"]!!.fields - "key")) }
            assertTrue(e.message, e.unknown && e.message!!.endsWith("Look before you do it again."))
        }
    }

    @Test fun onlyTheNodesOwnAnswerSaysWhatCameOfIt() {
        for (o in v["outcomes"].list) assertEquals(o.toString(), o["known"].bool, ChangeKey.outcomeKnown(o["status"].int!!, o["byNode"].bool!!))
    }

    // ---- a place's changes ----

    @Test fun whatIsSentFromAPlaceGoesWithTheVectorsKeys() {
        assertEquals(v["heldMs"].long, Once.HELD_MS)
        val cases = v["sends"].list
        assertTrue(cases.isNotEmpty())
        for (case in cases) {
            var now = 1_000_000L
            val place = Once { now }
            val made = ArrayList<String>()
            for ((i, step) in case["steps"].list.withIndex()) {
                now += step["waitMs"].long!!
                if (step["edited"].bool!!) place.edited()
                val sent = place.begin(messages, Json.obj("room" to "forge", "text" to step["send"].string))
                if (sent.key !in made) made += sent.key
                place.end(sent, lost = !ChangeKey.outcomeKnown(step["status"].int!!, step["byNode"].bool!!))
                assertEquals("${case["name"].string}, step $i", step["key"].int, made.indexOf(sent.key))
            }
        }
    }

    @Test fun twoSentOneAfterTheOtherAreTwoTheSameWordsToo() {
        val place = Once()
        val a = place.begin(messages, said)
        val b = place.begin(messages, said)
        assertNotEquals(a.key, b.key)
        place.end(a, lost = true)
        place.end(b, lost = false)
        assertEquals(a.key, place.begin(messages, said).key)
    }

    @Test fun whatWasLostIsFoundByItsWordsToGoWhereItWentFirst() {
        var now = 0L
        val place = Once { now }
        val steer = place.begin("/api/turns/steer", Json.obj("turn" to "tn_1", "text" to "shorter"))
        assertNull(place.lostWith("shorter"))
        place.end(steer, lost = true)
        assertSame(steer, place.lostWith("shorter"))
        assertNull(place.lostWith("longer"))
        val task = place.begin("/api/team/tasks", Json.obj("title" to "Notes", "goal" to "Write the notes."))
        place.end(task, lost = true)
        assertSame("a task's words are its goal", task, place.lostWith("Write the notes."))
        now += Once.HELD_MS
        assertNull(place.lostWith("shorter"))
    }

    @Test fun aPlaceLeftAndComeBackToIsTheSame() {
        assertSame(Once.at("message forge"), Once.at("message forge"))
        assertFalse(Once.at("message forge") === Once.at("message den"))
        // (Another node is told nothing of what was lost on its way to the one before.)
        val before = Once.at("message forge")
        before.end(before.begin(messages, said), lost = true)
        Once.forget()
        assertNull(Once.at("message forge").lostWith("Please look at the importer."))
    }

    // ---- sent to a node ----

    @Test fun aChangeSentAgainAfterItsAnswerWasLostIsTheSameChange() {
        TestNode(TestNode.lost, TestNode.answer("200 OK", """{"id":"m1"}"""), TestNode.answer("200 OK", """{"id":"m2"}""")).use { node ->
            val one = Once()
            val c = client(node)
            val e = failed { c.once(one, messages, said) }
            assertTrue(e.unknown)
            assertEquals("Lost the connection to 127.0.0.1, so it may have gone through. Sending the same again in the next five minutes won't do it twice.", e.message)
            runBlocking {
                assertEquals("m1", c.once(one, messages, said)["id"].string)
                assertEquals("m2", c.once(one, messages, said)["id"].string)
            }
            val (first, again, next) = node.taken.map(::key)
            assertTrue(ChangeKey.takes(first!!))
            assertEquals("sent again, the same change", first, again)
            assertNotEquals("once the node has said, another", first, next)
            assertEquals("the same words, and nothing else in it", Json.Obj(said.fields + ("key" to Json.Str(first))), node.taken[0].json)
        }
    }

    @Test fun aNodeFromBeforeIsSentNoKey() {
        TestNode(TestNode.lost, TestNode.answer("200 OK", "{}")).use { node ->
            val one = Once()
            val c = client(node, level = 0)
            val e = failed { c.once(one, messages, said) }
            assertTrue(e.unknown)
            assertEquals("Lost the connection to 127.0.0.1, so it may have gone through. Look before you do it again.", e.message)
            runBlocking { c.once(one, messages, said) }
            assertEquals(listOf(said, said), node.taken.map { it.json })
        }
    }

    @Test fun whatTheNodeRefusedIsDoneWithAndItsWordsAreItsOwn() {
        TestNode(TestNode.answer("409 Conflict", """{"error":"the room is closed"}"""), TestNode.answer("200 OK", "{}")).use { node ->
            val one = Once()
            val c = client(node)
            val e = failed { c.once(one, messages, said) }
            assertEquals("the room is closed", e.message)
            assertFalse(e.unknown)
            runBlocking { c.once(one, messages, said) }
            assertTwoChanges(node)
        }
    }

    // (An edge's own failure, or a proxy's for a node that's away, is nobody's word: the node answers in JSON.)
    @Test fun whatStandsBetweenSaysNothingOfAChange() {
        for (status in listOf("502 Bad Gateway", "503 Service Unavailable", "504 Gateway Timeout", "520 Web Server Error", "524 A Timeout Occurred", "403 Forbidden")) {
            TestNode(TestNode.answer(status, "<html>", "text/html"), TestNode.answer("200 OK", "{}")).use { node ->
                val one = Once()
                val c = client(node)
                val e = failed { c.once(one, messages, said) }
                assertTrue(status, e.unknown && e.unreachable)
                val code = status.take(3).toInt()
                val why = if (code in 502..504) "Invincible's node isn't answering ($code)" else "Something in front of the node answered $code"
                assertEquals("$why, so it may have gone through. Sending the same again in the next five minutes won't do it twice.", e.message)
                runBlocking { c.once(one, messages, said) }
                assertOneChange(node, status)
            }
        }
        TestNode(TestNode.answer("413 Content Too Large", "<html>", "text/html")).use { node ->
            assertFalse("refused before it was read, whoever says so", failed { client(node).once(Once(), messages, said) }.unknown)
        }
    }

    @Test fun anAnswerCutOffOrNotTheNodesSaysNothingOfAChange() {
        val cut: (java.io.OutputStream) -> Unit = { it.write("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 400\r\nconnection: close\r\n\r\n{\"id\":".toByteArray()) }
        for (answer in listOf(cut, TestNode.answer("200 OK", "<html>a portal's own page</html>", "text/html"))) {
            TestNode(answer, TestNode.answer("200 OK", "{}")).use { node ->
                val one = Once()
                val c = client(node)
                assertTrue(failed { c.once(one, messages, said) }.unknown)
                runBlocking { c.once(one, messages, said) }
                assertOneChange(node)
            }
        }
    }

    // (It was passed on to another node, and lost there: the node says that nobody knows, and would of a repeat.)
    @Test fun aNodeThatDoesntKnowSaysSoAndTheKeyIsDoneWith() {
        TestNode(TestNode.answer("502 Bad Gateway", """{"error":"rack stopped answering","unknown":true}"""), TestNode.answer("200 OK", "{}")).use { node ->
            val one = Once()
            val c = client(node)
            val e = failed { c.once(one, messages, said) }
            assertTrue(e.unknown && e.unknownByNode)
            assertFalse("the node answered", e.unreachable)
            assertEquals("rack stopped answering, so it may have gone through. Look before you do it again.", e.message)
            runBlocking { c.once(one, messages, said) }
            assertTwoChanges(node)
        }
    }

    // (Its repeat's 409 says that it stopped in the middle: not the 409 of a turn that has ended.)
    @Test fun aNodeThatStoppedInTheMiddleSaysItOnce() {
        TestNode(TestNode.answer("409 Conflict", """{"error":"This node stopped while it did this, so it may have gone through. Look before you send it again.","unknown":true}""")).use { node ->
            val e = failed { client(node).once(Once(), messages, said) }
            assertTrue(e.status == 409 && e.unknown)
            assertEquals("This node stopped while it did this, so it may have gone through. Look before you do it again.", e.message)
        }
    }

    @Test fun whatNeverLeftIsntSaidToHave() {
        val port = ServerSocket(0, 50, java.net.InetAddress.getLoopbackAddress()).use { it.localPort }
        val one = Once()
        val c = NodeClient("http://127.0.0.1:$port", signer, NodePin().also { it.changeKeys = ChangeKey.READ })
        val e = failed { c.once(one, messages, said) }
        assertEquals("Nothing answers at 127.0.0.1. Is the node running?", e.message)
        assertTrue(e.unreachable)
        assertFalse(e.unknown)
        assertNull(one.lostWith("Please look at the importer."))
        // Nor what waits for the node's proof.
        val shut = NodeClient("http://127.0.0.1:$port", signer, NodePin(proofFirst = true))
        assertFalse(failed { shut.once(one, messages, said) }.unknown)
        assertNull(one.lostWith("Please look at the importer."))
    }

    @Test fun aRepeatThatHadBeenDoneSaysWhen() {
        val at = java.time.ZonedDateTime.of(2026, 11, 30, 14, 2, 0, 0, java.time.ZoneId.systemDefault()).toInstant().toEpochMilli()
        TestNode(TestNode.lost, TestNode.answer("200 OK", """{"id":"m1","repeated":{"at":$at}}"""), TestNode.answer("200 OK", """{"id":"m2"}""")).use { node ->
            val heard = ArrayList<String>()
            val one = Once()
            val c = client(node, repeated = { heard += it })
            failed { c.once(one, messages, said) }
            runBlocking {
                c.once(one, messages, said)
                c.once(one, messages, said)
            }
            assertEquals(heard.toString(), 1, heard.size)
            assertTrue(heard[0], Regex("^Already done at .*2:02").containsMatchIn(heard[0]))
        }
        for (answer in listOf(Json.obj(), Json.obj("repeated" to Json.obj()), Json.Null, null)) assertNull(ChangeKey.alreadyDone(answer))
    }

    @Test fun aChangeCalledOffOnItsWayIsHeld() = runBlocking<Unit> {
        val taken = CompletableDeferred<Unit>()
        val late: (java.io.OutputStream) -> Unit = { out -> taken.complete(Unit); Thread.sleep(400); TestNode.answer("200 OK", "{}")(out) }
        TestNode(late, TestNode.answer("200 OK", "{}")).use { node ->
            val one = Once()
            val c = client(node)
            val job = CoroutineScope(Dispatchers.IO).launch { c.once(one, messages, said) }
            withTimeout(5_000) { taken.await() }
            job.cancel()
            job.join()
            c.once(one, messages, said)
            assertOneChange(node)
        }
    }

    // ---- your message, whose turn is the node's ----

    private val ask = Json.obj("role" to "planner", "conversation" to "cv_1", "messages" to listOf(mapOf("role" to "user", "content" to "Tidy the logs.")))

    @Test fun aMessageWhoseAnswerWasLostSentAgainIsTheSameMessage() = runBlocking<Unit> {
        TestNode(TestNode.lost, TestNode.events("""{"type":"turn","id":"tn_1"}""", """{"type":"done"}"""), TestNode.events("""{"type":"turn","id":"tn_2"}""")).use { node ->
            val one = Once()
            val c = client(node)
            val e = failed { c.chat(one, ask).toList() }
            assertTrue(e.unknown)
            assertTrue(e.message, e.message!!.endsWith("so it may have gone through. Sending the same again in the next five minutes won't do it twice."))
            assertEquals(listOf("turn", "done"), c.chat(one, ask).toList().map { it["type"].string })
            assertNull("its turn was told: it is another message now", one.lostWhere { true })
            c.chat(one, ask).toList()
            val keys = node.taken.map(::key)
            assertEquals(keys[0], keys[1])
            assertNotEquals(keys[0], keys[2])
            assertEquals(Json.Obj(ask.fields + ("key" to Json.Str(keys[0]!!))), node.taken[0].json)
        }
    }

    @Test fun aMessageAnsweredWithNothingMayHaveGoneThroughAndOneCutOffAfterItsTurnHas() {
        TestNode(TestNode.events()).use { node ->
            val one = Once()
            assertTrue(failed { client(node).chat(one, ask).toList() }.unknown)
            assertTrue(one.lostWhere { true } != null)
        }
        // (Cut off once its first event has been heard: one that comes with the cut may go with it.)
        val first = CountDownLatch(1)
        val cut: (java.io.OutputStream) -> Unit = { out ->
            out.write("HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ntransfer-encoding: chunked\r\n\r\n1e\r\ndata: {\"type\":\"turn\",\"id\":1}\n\n\r\n".toByteArray())
            out.flush()
            first.await(5, TimeUnit.SECONDS)
        }
        TestNode(cut).use { node ->
            val one = Once()
            val heard = ArrayList<Json>()
            val e = failed { client(node).chat(one, ask).collect { heard += it; first.countDown() } }
            assertEquals(1, heard.size)
            assertFalse(e.message, e.message!!.contains("may have gone through"))
            assertNull(one.lostWhere { true })
        }
    }

    @Test fun aMessageLeftBeforeAWordOfItCameIsHeld() = runBlocking<Unit> {
        val beats: (java.io.OutputStream) -> Unit = { out ->
            out.write("HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\n\r\n: beat\n\n".toByteArray())
            out.flush()
            Thread.sleep(60_000)
        }
        TestNode(beats, TestNode.events("""{"type":"turn","id":"tn_1"}""")).use { node ->
            val one = Once()
            val c = client(node)
            val reading = CompletableDeferred<Unit>()
            val job = CoroutineScope(Dispatchers.IO).launch { c.chat(one, ask, alive = { reading.complete(Unit) }).collect {} }
            withTimeout(5_000) { reading.await() }
            job.cancel()
            withTimeout(5_000) { job.join() }
            c.chat(one, ask).toList()
            assertOneChange(node)
        }
    }

    @Test fun aRefusedMessageIsTheNodesWord() {
        TestNode(TestNode.answer("409 Conflict", """{"error":"it's still working in that chat"}""")).use { node ->
            val one = Once()
            assertEquals("it's still working in that chat", failed { client(node).chat(one, ask).toList() }.message)
            assertNull(one.lostWhere { true })
        }
    }

    @Test fun aMessageToANodeFromBeforeGoesWithoutAKey() = runBlocking<Unit> {
        TestNode(TestNode.events("""{"type":"turn","id":"tn_1"}""")).use { node ->
            client(node, level = 0).chat(Once(), ask).toList()
            assertEquals(ask, node.taken[0].json)
        }
    }

    // ---- every place that sends one ----

    @Test fun noScreenSendsAKeyedChangeWithoutAKey() {
        val routes = routes.map { it["path"].string!! }
        val files = File("src/main/kotlin").walkTopDown().filter { it.extension == "kt" }.associate { it.name to it.readText() }
        // (Each as it is written out, and by the names files give it.)
        val named = routes.map { "\"$it\"" } + files.values.flatMap { text -> Regex("const val (\\w+) = (\"[^\"]+\")").findAll(text).filter { it.groupValues[2].trim('"') in routes }.map { it.groupValues[1] } }
        assertTrue(named.toString(), named.size > routes.size && "CHAT" in named && "QUEUE" in named)
        val without = files.flatMap { (file, text) ->
            text.lines().filter { line -> named.any { Regex("\\b(post|events)\\(${Regex.escape(it)}[,)]").containsMatchIn(line) } }.map { "$file: ${it.trim()}" }
        }
        // (NodeClient.chat's own, which puts the key in it.)
        assertEquals(listOf("NodeClient.kt"), without.map { it.substringBefore(":") })
    }

    @Test fun aMessageWhoseStreamWentQuietSaysWhatIsKnownOfIt() {
        assertEquals("The link to your node went quiet, so it may have gone through. Sending the same again in the next five minutes won't do it twice.", Unknown.said(Unknown.QUIET, keyed = true, byNode = false))
        assertEquals("The link to your node went quiet, so it may have gone through. Look before you do it again.", Unknown.said(Unknown.QUIET, keyed = false, byNode = false))
    }

    @Test fun aFailureNobodyKnowsTheOutcomeOfSaysItInItsTitle() {
        val lost = NodeError(0, "Lost the connection to homelab, so it may have gone through. Look before you do it again.", unreachable = true, unknown = true)
        assertEquals("It may have gone through" to "Lost the connection to homelab. Look before you do it again.", Unknown.titled("Not sent", lost))
        assertEquals("Not sent" to "the room is closed", Unknown.titled("Not sent", NodeError(409, "the room is closed")))
    }
}
