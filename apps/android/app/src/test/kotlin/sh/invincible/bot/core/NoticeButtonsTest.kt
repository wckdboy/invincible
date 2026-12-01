package sh.invincible.bot.core

import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import sh.invincible.bot.core.NoticeButtons.Answer
import sh.invincible.bot.core.NoticeButtons.Button

/**
 * Nothing is answered from a locked screen: a notification has buttons only where Android holds each behind the device's own
 * unlock (12 and later), and the receiver of an answer refuses one while the device is locked, whatever pressed it.
 */
class NoticeButtonsTest {
    private val approval = NotifyPayload.Notice("approval", "Your agent asks your approval", "An action is waiting.", "inbox", null, null, false, "t-approval0123456789abcd", "a_0123456789abcdefghijkl", true)
    private val delete = approval.copy(approvable = false)
    private val task = NotifyPayload.Notice("finished", "Your agent's task: Proven", "Its changes are ready to ship.", "task", null, "task-abc123def456", true, "t-task0123456789abcdefgh", null, false)
    private val all = listOf(approval, delete, task)

    @Test fun beforeAndroid12ANotificationHasNoButtons() {
        for (sdk in listOf(29, 30)) for (n in all) assertEquals("SDK $sdk, ${n.kind}", emptyList<Button>(), NoticeButtons.of(n, sdk))
    }

    @Test fun fromAndroid12ItHasTheOnesItsMatterTakes() {
        for (sdk in listOf(31, 33, 36)) {
            assertEquals(listOf(Button.APPROVE, Button.DECLINE), NoticeButtons.of(approval, sdk))
            assertEquals("a delete's name is typed in the app", listOf(Button.DECLINE), NoticeButtons.of(delete, sdk))
            assertEquals(listOf(Button.SHIP), NoticeButtons.of(task, sdk))
            assertEquals("work that can't be shipped", emptyList<Button>(), NoticeButtons.of(task.copy(ship = false), sdk))
            assertEquals("no approval's own", emptyList<Button>(), NoticeButtons.of(approval.copy(kind = "question"), sdk))
            assertEquals("no approval named", emptyList<Button>(), NoticeButtons.of(approval.copy(action = null), sdk))
        }
    }

    /** A connected app's approval, as the node tells it (core's notify.ts actionItem): said as an app's, and declined alone. Its
     * yes is the whole of it's, in the app. */
    @Test fun aConnectedAppsApprovalIsDeclinedAloneWhereItIsTold() {
        val payload = """{"v":1,"kind":"approval","title":"A connected app asks your approval","body":"An action is waiting for your answer in Needs you.","open":"inbox","tag":"action.a_0123456789abcdefghijkl","action":"a_0123456789abcdefghijkl"""
        for (approvable in listOf("\",\"approvable\":false}", "\"}")) {
            val told = NotifyPayload.read(Json.parse(payload + approvable))!!
            assertEquals("the app is said first, in the node's own words", "A connected app asks your approval", told.title)
            for (sdk in listOf(31, 33, 36)) assertEquals(listOf(Button.DECLINE), NoticeButtons.of(told, sdk))
            assertEquals("and a tap opens what waits", "inbox", NotifyPayload.address(told))
        }
        val notices = java.io.File("src/main/kotlin/sh/invincible/bot/app/Notices.kt").readText()
        assertTrue("shown as it is told", ".setContentTitle(n.title)" in notices && ".setContentText(n.body)" in notices)
    }

    /** A yes is never given from a notification: its button opens the app, as Ship it… does; Decline alone is answered there. */
    @Test fun onlyDeclineIsAnsweredWhereItIsTold() = assertEquals(listOf(Button.DECLINE), Button.entries.filter { !it.inApp })

    private fun answer(approve: Boolean = false, locked: () -> Boolean): Pair<Answer, Long> {
        var waited = 0L
        val answer = runBlocking { NoticeButtons.answer(approve, locked) { waited += it } }
        return answer to waited
    }

    @Test fun anAnswerIsRefusedWhileTheDeviceIsLocked() {
        val (answer, waited) = answer { true }
        assertEquals(Answer.LOCKED, answer)
        assertTrue("it is given up on well inside a receiver's ten seconds: $waited ms", waited in 1_000..5_000)
    }

    @Test fun anAnswerGoesAtOnceWhereItIsUnlocked() = assertEquals(Answer.SEND to 0L, answer { false })

    /** Unlocked for the very press, the device may still say it is locked for a moment: it is asked again, not refused. */
    @Test fun anAnswerJustUnlockedForGoes() {
        var asked = 0
        val (answer, waited) = answer { ++asked <= 3 }
        assertEquals(Answer.SEND, answer)
        assertTrue("$waited ms", waited in 1..1_000)
    }

    @Test fun aYesIsNeverGivenHereLockedOrNot() {
        assertEquals(Answer.OPEN_APP to 0L, answer(approve = true) { true })
        assertEquals(Answer.OPEN_APP to 0L, answer(approve = true) { false })
    }

    /** What Notices shows and its receiver answers is this rule, and nothing beside it (neither can be drawn on a JVM). */
    @Test fun theNotificationAndItsReceiverAreHeldToIt() {
        val source = java.io.File("src/main/kotlin/sh/invincible/bot/app/Notices.kt").readText()
        fun times(words: String) = source.split(words).size - 1
        assertEquals("one place adds a button", 1, times(".addAction("))
        assertTrue(Regex("""if \(Build\.VERSION\.SDK_INT >= NoticeButtons\.UNLOCKS\) for \(b in NoticeButtons\.of\(n, Build\.VERSION\.SDK_INT\)\) \{""").containsMatchIn(source))
        assertEquals("and makes one, behind the unlock", listOf(1, 1), listOf(times("Notification.Action.Builder("), times(".setAuthenticationRequired(true)")))
        val receiver = source.substring(source.indexOf("class NoticeAnswer"))
        assertTrue(receiver.contains("when (NoticeButtons.answer(approve, locked = { keyguard.isDeviceLocked }, pause = { delay(it) })) {"))
        assertEquals("an answer is sent from one place, where the rule says so, and is a no", 1, times("/api/actions/decide"))
        assertTrue(receiver.substring(receiver.indexOf("Answer.SEND ->")).contains("client.post(\"/api/actions/decide\", Json.obj(\"id\" to action, \"approve\" to false))"))
    }
}
