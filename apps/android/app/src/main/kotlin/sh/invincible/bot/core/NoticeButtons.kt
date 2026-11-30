package sh.invincible.bot.core

/**
 * A notification's buttons, and whether an answer from one is taken: nothing is answered from a locked screen, held twice. A
 * button is offered only where Android itself holds it behind the device's unlock, and the receiver of an answer refuses one
 * while the device is locked, whatever pressed it. (Pure, so the tests hold it at each Android.)
 */
object NoticeButtons {
    /** Android 12: a notification's button can ask for the device's unlock (setAuthenticationRequired) from here on. */
    const val UNLOCKS = 31

    /** [inApp]: it opens the app, at the matter, behind the keyguard; else it is answered where it is told. */
    enum class Button(val words: String, val inApp: Boolean) { APPROVE("Approve…", true), DECLINE("Decline", false), SHIP("Ship it…", true) }

    /**
     * What [n] offers on this Android ([sdk]). Before [UNLOCKS], nothing at all: a button offered while the device is unlocked
     * would still be there once it locks, with nothing to hold it, and one that only opens the app says no more than the
     * notification itself, whose tap does that behind the keyguard.
     */
    fun of(n: NotifyPayload.Notice, sdk: Int): List<Button> {
        if (sdk < UNLOCKS) return emptyList()
        val approval = n.kind == "approval" && n.action != null
        return listOfNotNull(
            // (A delete is approved only where its name is typed, in the app.)
            Button.APPROVE.takeIf { approval && n.approvable },
            Button.DECLINE.takeIf { approval },
            Button.SHIP.takeIf { n.task != null && n.ship },
        )
    }

    /** What becomes of an answer pressed on a notification: told to open the app, refused as the device is locked, or sent. */
    enum class Answer { OPEN_APP, LOCKED, SEND }

    /**
     * Sent only once the device says it is unlocked. Unlocked for the very press, it may say so a moment after the press is
     * handed over, so it is asked for up to [WAIT] ms before it is refused: it is never sent while it says it is locked. A yes
     * is never given here.
     */
    suspend fun answer(approve: Boolean, locked: () -> Boolean, pause: suspend (Long) -> Unit): Answer {
        if (approve) return Answer.OPEN_APP
        var waited = 0L
        while (locked()) {
            if (waited >= WAIT) return Answer.LOCKED
            pause(AGAIN)
            waited += AGAIN
        }
        return Answer.SEND
    }

    private const val WAIT = 3_000L
    private const val AGAIN = 100L
}
