package sh.invincible.bot.core

import java.io.OutputStream
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * An answer that begins within a second whatever its work takes (the node's early head): a space, one more every ten
 * seconds, then the answer, or the failure that came of it at 200, in as many fields as a quick one would have. Its bytes
 * are a real node's, as it sent them (30 November 2026), the time between them this test's.
 */
class SlowAnswerTest {
    private val signer = object : Signer {
        override val device = "c_" + "A".repeat(87)
        override fun sign(message: ByteArray) = ByteArray(64)
    }

    private val head = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nCache-Control: no-store, no-transform\r\nX-Content-Type-Options: nosniff\r\n" +
        "Referrer-Policy: no-referrer\r\nX-Frame-Options: DENY\r\nx-accel-buffering: no\r\nDate: Mon, 30 Nov 2026 19:58:46 GMT\r\nTransfer-Encoding: chunked\r\n\r\n"

    private fun chunk(text: String) = "${text.toByteArray().size.toString(16)}\r\n$text\r\n"

    /** As the node sends one: its head and a space at once, a space each [everyMs] for [spaces] more, then [answer] and its end. */
    private fun slow(answer: String, spaces: Int = 0, everyMs: Long = 0): (OutputStream) -> Unit = { out ->
        out.write((head + chunk(" ")).toByteArray())
        out.flush()
        repeat(spaces) {
            Thread.sleep(everyMs)
            out.write(chunk(" ").toByteArray())
            out.flush()
        }
        out.write((chunk(answer) + "0\r\n\r\n").toByteArray())
        out.flush()
    }

    private fun client(node: TestNode, waitMs: Int = 60_000) = NodeClient(node.origin, signer, NodePin().also { it.changeKeys = ChangeKey.READ }, waitMs = waitMs)

    private fun failed(block: suspend () -> Unit): NodeError = runBlocking { runCatching { block() }.exceptionOrNull() as NodeError }

    // (What the app waits for is the next of it, a space among them, never the whole: work may take minutes.)
    @Test fun workThatTakesLongerThanTheAppWaitsForAWordIsWaitedForWhileItsSpacesCome() = runBlocking<Unit> {
        val waitMs = 3_000
        TestNode(slow("""{"slow":true}""", spaces = 16, everyMs = 250)).use { node ->
            val c = client(node, waitMs)
            listOf<suspend () -> Json>({ c.get("/api/team") }, { c.post("/api/loops", Json.obj()) }, { c.once(Once(), "/api/loops/run", Json.obj("name" to "nightly")) })
                .map { ask -> async { System.nanoTime().let { began -> ask() to System.nanoTime() - began } } }
                .forEach {
                    val (said, took) = it.await()
                    assertEquals(Json.obj("slow" to true), said)
                    assertTrue("it took longer than the app waits for a word", took > waitMs * 1_000_000L)
                }
        }
    }

    @Test fun anAnswerThatBeganAndStandsStillIsNobodyThereAndAChangeMayHaveGoneThrough() {
        val still: (OutputStream) -> Unit = { out ->
            out.write((head + chunk(" ")).toByteArray())
            out.flush()
            Thread.sleep(20_000)
        }
        TestNode(still).use { node ->
            val read = failed { client(node, 300).get("/api/team") }
            assertEquals("No answer from 127.0.0.1 in time.", read.message)
            assertTrue(read.unreachable)
            val one = Once()
            val change = failed { client(node, 300).once(one, "/api/loops/run", Json.obj("name" to "nightly")) }
            assertEquals("No answer from 127.0.0.1 in time, so it may have gone through. Sending the same again in the next five minutes won't do it twice.", change.message)
            assertTrue(one.lostWhere { it["name"].string == "nightly" } != null)
        }
    }

    // A change sent with a key goes only to a node that begins every answer within a second and says a space every ten: one
    // that says nothing for half a minute (three missed) isn't there, and whoever pressed Send isn't left a minute.
    @Test fun aChangeSentWithAKeyIsWaitedForHalfAsLong() {
        val still: (OutputStream) -> Unit = { Thread.sleep(20_000) }
        TestNode(still).use { node ->
            val c = NodeClient(node.origin, signer, NodePin().also { it.changeKeys = ChangeKey.READ }, waitMs = 60_000, keyedWaitMs = 300)
            val began = System.nanoTime()
            assertTrue(failed { c.once(Once(), "/api/loops/run", Json.obj("name" to "nightly")) }.unknown)
            assertTrue("within its own wait, not any other's", System.nanoTime() - began < 15_000_000_000L)
        }
        // (A node from before it begins what it answers as its work ends: waited for as ever.)
        TestNode({ out -> Thread.sleep(1_500); TestNode.answer("200 OK", "{}")(out) }).use { node ->
            runBlocking { NodeClient(node.origin, signer, NodePin(), keyedWaitMs = 300).once(Once(), "/api/loops/run", Json.obj("name" to "nightly")) }
        }
    }

    // A GET's answer begins early only for one that says it reads a failure that comes late: one that doesn't is answered
    // when its work is done, and a read of more than a minute was "No answer" (measured on a real node, 75 s of work).
    @Test fun whatIsAskedSaysItReadsAFailureThatComesLateAndSignsIt() = runBlocking<Unit> {
        val cases = Fixture.vectors["changeKeys"]!!["late"].list
        assertEquals(2, cases.size)
        for (c in cases) assertEquals(c["asked"].string, RequestAuth.readsLate(c["path"].string!!))
        val signed = mutableListOf<String>()
        val recording = object : Signer {
            override val device = signer.device
            override fun sign(message: ByteArray): ByteArray = ByteArray(64).also { signed += String(message, Charsets.UTF_8) }
        }
        TestNode(slow("{}")).use { node ->
            val c = NodeClient(node.origin, recording)
            c.get("/api/team")
            c.post("/api/team/room", Json.obj("id" to "forge"))
            c.once(Once(), "/api/team/give", Json.obj("goal" to "Write the notes."))
            assertEquals(listOf("/api/team?late=1", "/api/team/room?late=1", "/api/team/give?late=1"), node.taken.map { it.path })
            assertEquals("what is signed is what is asked", node.taken.map { it.path }, signed.map { it.lines()[2] })
            // (Whoami's proof is asked as it always was: any node, however old, answers it.)
            c.provenWhoami("c2xpY2UtOC1jaGFsbGVuZ2U")
            assertEquals("/api/whoami?challenge=c2xpY2UtOC1jaGFsbGVuZ2U", node.taken.last().path)
        }
    }

    @Test fun aFailureThatCameLateIsTheRefusalItIsOfAReadAsOfAChange() {
        TestNode(slow("""{"error":"the room is closed","status":409}""")).use { node ->
            for (ask in listOf<suspend () -> Unit>({ client(node).get("/api/team") }, { client(node).post("/api/team/messages", Json.obj()) })) {
                val e = failed(ask)
                assertEquals(409 to "the room is closed", e.status to e.message)
                assertFalse(e.unreachable || e.unknown)
            }
        }
        // (With all that a quick one says: what each field was refused for.)
        TestNode(slow("""{"error":"invalid input","issues":[{"path":["goal"],"message":"too short"}],"status":400}""")).use { node ->
            assertEquals(400, failed { client(node).post("/api/team/give", Json.obj()) }.status)
        }
    }

    @Test fun oneNobodyKnowsTheOutcomeOfSaysSoThoughItCameLate() {
        TestNode(slow("""{"error":"rack stopped answering","unknown":true,"status":502}"""), TestNode.answer("200 OK", "{}")).use { node ->
            val one = Once()
            val e = failed { client(node).once(one, "/api/loops/run", Json.obj("name" to "nightly")) }
            assertTrue(e.unknown && e.unknownByNode)
            assertEquals("rack stopped answering, so it may have gone through. Look before you do it again.", e.message)
            assertEquals("its key is done with", null, one.lostWhere { true })
        }
    }

    // (An answer may hold these words among others: only these fields, and no more, are a failure.)
    @Test fun anAnswerThatOnlyHoldsTheseFieldsAmongOthersIsAnAnswer() = runBlocking<Unit> {
        for (text in listOf("""{"error":"gave-up","status":"failed"}""", """{"error":null,"status":200}""", """{"error":"gave-up","status":409,"id":"task-1"}""", """[{"error":"x","status":409}]""")) {
            TestNode(slow(text)).use { node ->
                assertEquals(text, Json.parse(text), client(node).get("/api/team/task"))
                assertEquals(text, Json.parse(text), client(node).post("/api/team/task", Json.obj()))
            }
        }
    }

    @Test fun anAnswerCutOffInItsSpacesIsALostConnection() {
        val cut: (OutputStream) -> Unit = { out -> out.write((head + chunk(" ") + chunk(" ")).toByteArray()) }
        TestNode(cut).use { node ->
            val e = failed { client(node).post("/api/loops", Json.obj()) }
            assertEquals("Lost the connection to 127.0.0.1.", e.message)
            assertTrue(e.unreachable && e.unknown)
        }
    }
}
