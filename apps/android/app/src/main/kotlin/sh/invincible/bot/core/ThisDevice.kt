package sh.invincible.bot.core

/** What this device is in the app's words, as the iPhone and iPad app calls its own: a phone, or a tablet. */
object ThisDevice {
    /** Set as the app starts and as its screen is drawn anew (AppModel.of). */
    @Volatile var kind: String = "phone"

    /** A tablet is 600 dp at its narrowest, however it is held (as Android's own sw600dp reads it). */
    fun kindOf(narrowestDp: Int): String = if (narrowestDp >= 600) "tablet" else "phone"
}
