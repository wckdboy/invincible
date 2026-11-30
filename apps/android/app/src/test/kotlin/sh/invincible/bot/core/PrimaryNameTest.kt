package sh.invincible.bot.core

import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.time.ZoneOffset

/**
 * What your agent is called (Primary.kt, the PWA's lib/primary.ts): its name as the node says it, at most forty
 * characters, where it spoke in a thread and whose steer it was; and the app, which is Invincible whatever its agent is
 * named, where the app is meant. The vectors are made with an agent its owner named "Your agent" (vectors.ts).
 */
class PrimaryNameTest {
    @After fun unnamed() = Primary.named(null)

    @Test fun isItsOwnersNameForItAndInvincibleUntilItHasOne() {
        assertEquals("Invincible", Primary.name)
        Primary.named("  Argus ")
        assertEquals("Argus", Primary.name)
        for (none in listOf(null, "", "   ")) {
            Primary.named("Argus")
            Primary.named(none)
            assertEquals("Invincible", Primary.name)
        }
    }

    @Test fun isAtMostFortyCharactersCountedAsTheWebCountsThem() {
        for (kept in listOf("a".repeat(39), "a".repeat(40), "🦅".repeat(20), "🦅".repeat(21), "🦅".repeat(40))) {
            Primary.named(kept)
            assertEquals(kept, Primary.name)
        }
        Primary.named("a".repeat(41))
        assertEquals("a".repeat(40), Primary.name)
        // (Forty characters, eighty UTF-16 units: counted in units, it was cut to twenty.)
        Primary.named("🦅".repeat(50))
        assertEquals("🦅".repeat(40), Primary.name)
    }

    @Test fun anEmojiAtTheCutIsKeptWholeOrLeftOut() {
        // (Its two halves are the fortieth and the forty-first unit: cut between them, the name ended in half an emoji.)
        Primary.named("a".repeat(39) + "🦅" + "b")
        assertEquals("a".repeat(39) + "🦅", Primary.name)
        Primary.named("a".repeat(40) + "🦅")
        assertEquals("a".repeat(40), Primary.name)
    }

    @Test fun whoSpokeInAThreadIsNamedAsTheWebNamesThem() {
        val t = Fixture.vectors["timelines"]!!
        val agents = Fixture.vectors["agents"]!!["snapshot"]["agents"].list.map(Agent::of)
        val want = t["speakers"].list.map { it.string }
        assertTrue("the vectors hold your agent's words, the agents' and an unnamed one's", want.containsAll(listOf("You", "Your agent", "The agents", "tester")))
        Primary.named("Your agent")
        assertEquals(want, t["messages"].list.map { Speaker.of(it, agents) })
        Primary.named("Argus")
        assertEquals(want.map { if (it == "Your agent") "Argus" else it }, t["messages"].list.map { Speaker.of(it, agents) })
    }

    @Test fun anAgentIsNamedByTheNameItHadThenTheOneItHasThenItsHandle() {
        val agents = listOf(Agent.of(Json.obj("id" to "ada", "name" to "Ada")))
        fun said(name: Any?, by: String = "ada") = Speaker.of(Json.obj("speaker" to by, "speakerName" to name), agents)
        assertEquals("Ada Byron", said("Ada Byron"))
        assertEquals("Ada", said(""))
        assertEquals("Ada", said(null))
        assertEquals("bea", said("", by = "bea"))
    }

    @Test fun whoseSteerItWasIsNamedInItsRunsTimeline() {
        val cases = Fixture.vectors["steer"]!!["tasks"].list.filter { it["waiting"]["lines"].list.isNotEmpty() }
        assertTrue("the vectors hold your agent's steer", cases.any { c -> c["waiting"]["lines"].list.any { it.string!!.startsWith("Your agent: ") } })
        for (name in listOf("Your agent", "Argus")) {
            Primary.named(name)
            for (c in cases) {
                // (The lines are what it hasn't taken; the timeline holds the taken too, of which this keeps none.)
                val steers = Json.arr(c["task"]["steers"].list.filter { it["taken"] == null })
                val task = TeamTask.of(Json.obj("id" to "task-steered", "assignee" to "ada", "status" to c["task"]["status"].string, "steers" to steers))
                val events = RunTimeline.of(listOf(task.id), listOf(task), emptyList(), 1_763_200_000_000, ZoneOffset.UTC).events
                val want = c["waiting"]["lines"].list.map { it.string!!.replace(Regex("^Your agent: "), "$name: ") }
                assertEquals(want, events.map { it.text }.filter { !it.startsWith("Given ") })
            }
        }
    }

    /** The screens' own words, read from their source as the web's primary.test.ts reads its views'. */
    private val sources = File("src/main/kotlin").walkTopDown().filter { it.extension == "kt" }.associate { it.name to it.readText() }

    @Test fun noScreenWritesYourAgentWhereItsNameGoes() {
        val written = sources.flatMap { (file, text) ->
            text.lines().filter { Regex("\"Your agent(\"|: \\$)").containsMatchIn(it) }.map { "$file: ${it.trim()}" }
        }
        // (A running sentence, "Your agent proposes …", the vectors' own.)
        assertEquals(written.toString(), 1, written.size)
        assertTrue(written[0], written[0].startsWith("Roster.kt: private fun named("))
    }

    @Test fun theAppIsInvincibleWhateverItsAgentIsNamed() {
        assertTrue(sources.getValue("Settings.kt").contains("\"A newer Invincible is out\""))
        // (The web's reachCard, of what this device is, as the iPhone's and the iPad's.)
        assertTrue(sources.getValue("ReachCard.kt").contains("\"It can't reach this \${ThisDevice.kind} when Invincible is closed.\""))
        assertTrue(sources.getValue("AgentsScreen.kt").contains("To use Invincible here again, join with a fresh invite."))
    }

    @Test fun whileItsNodeCantBeReachedTheBannerSaysTheWebsWords() {
        // (lib/alerts.ts CONNECTION's: a running sentence, whatever its name.)
        assertTrue(sources.getValue("Banner.kt").contains("\"Can't reach your agent right now. What you see may be out of date.\""))
    }
}
