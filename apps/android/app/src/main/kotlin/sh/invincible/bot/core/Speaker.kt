package sh.invincible.bot.core

/**
 * Who said a message of a room, as its thread and its room's page name them (the PWA's teamSpeaker, held to the vectors'
 * `timelines.speakers`): you, your agent by its name, the agents, or an agent by the name it had when it said it (which
 * outlives a rename and a removal), else the one it has now, else its handle.
 */
object Speaker {
    fun of(message: Json, agents: List<Agent>): String = when (val said = message["speaker"].string ?: "") {
        "owner" -> "You"
        "primary" -> Primary.name
        "system" -> "The agents"
        else -> message["speakerName"].string?.ifEmpty { null } ?: agents.firstOrNull { it.id == said }?.name ?: said
    }
}
