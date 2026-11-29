package sh.invincible.bot.core

/*
 * A device that joined by signing in (Easy Connect, core's connect.ts) and asks for what a sign-in never grants by itself:
 * fleet:admin, vault:write and brain:write wait for your approval on pairing's own path (GET /api/pairings lists the ask
 * beside the pairings, its `via` the provider it signed in with and its `scopes` what approving gives; the same
 * /api/pairings/approve and /reject answer it). Said in the web's words (views/fleet.ts' pairingCard and SCOPE_INFO), never
 * "asks to join": it is in the fleet already. The node approves it only for a device that holds every scope it asks for
 * (refused 403, naming them), so a phone that doesn't is offered no Approve. Pure, held by SignInAskTest.
 */
object SignInAsk {
    /** The providers by the names the web gives them. */
    val PROVIDER = mapOf("google" to "Google", "cloudflare" to "Cloudflare Access", "github" to "GitHub")

    /** What each scope lets a device do, in the web's words (views/fleet.ts' SCOPE_INFO). */
    val SCOPE_WORDS = linkedMapOf(
        "chat" to "Talk to your agent",
        "mind:read" to "Read memory, fleet, models and activity",
        "mind:write" to "Remember and forget",
        "vault:read" to "See secret names (never values)",
        "vault:write" to "Add, replace and delete keys",
        "brain:write" to "Change providers, the roster, loops and connectors",
        "gateway:mint" to "Mint scoped model-gateway tokens",
        "fleet:admin" to "Invite, approve and revoke devices; decide approvals; dismiss alerts",
        "sandbox" to "Create and use sandboxes",
        "connect" to "Run connector tools (never see their keys)",
    )

    /** How an ask is said: in its row ([caption] over [title]), and in its sheet ([heading], then [detail]). */
    data class Words(val caption: String, val title: String, val heading: String, val detail: String, val scopes: List<String>)

    /** A pending row of GET /api/pairings that is a signed-in device's ask, in words; null for a device asking to join. */
    fun of(p: Json): Words? {
        val via = p["via"].string ?: return null
        val name = p["name"].string ?: "A device"
        val provider = PROVIDER[via] ?: via
        val scopes = p["scopes"].list.mapNotNull { it.string }
        val plain = scopes.joinToString(" · ") { SCOPE_WORDS[it] ?: it }
        return Words(
            caption = "$name signed in with $provider",
            title = "Asks for: $plain",
            heading = "$name asks for full access",
            detail = "Signed in with $provider; it has the everyday permissions. Approving also lets it: $plain.",
            scopes = scopes,
        )
    }

    /** Whether this phone may approve an ask for [asks]: it holds every one of them ([holds] null: not said yet, so the
     * node decides). */
    fun approvable(asks: List<String>, holds: List<String>?): Boolean = holds == null || holds.containsAll(asks)
}
