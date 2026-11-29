package sh.invincible.bot.core

/*
 * A device that joined by signing in (Easy Connect, core's connect.ts) and asks for what a sign-in never grants by itself:
 * fleet:admin, vault:write and brain:write wait for your approval on pairing's own path (GET /api/pairings lists the ask
 * beside the pairings, its `via` the provider it signed in with and its `scopes` what approving gives; the same
 * /api/pairings/approve and /reject answer it). Said in core's words (sign-in-ask.ts' signInAsk, SCOPE_WORDS,
 * SSO_PROVIDER_NAMES), as every surface says it, never "asks to join": it is in the fleet already. The node approves it
 * only for a device that holds every scope it asks for (refused 403, naming them), so a phone that doesn't is offered no
 * Approve. Pure, held to the vectors' signInAsks (SignInAskTest).
 */
object SignInAsk {
    /** The providers by the names people know them by (core's SSO_PROVIDER_NAMES). */
    val PROVIDER = mapOf("google" to "Google", "cloudflare" to "Cloudflare Access", "github" to "GitHub")

    /** What each scope lets a device do, in the order offered (core's SCOPE_WORDS). */
    val SCOPE_WORDS = listOf(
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

    /** A scope in words, or as it is where it has none (one from a newer node). */
    fun scopeWords(scope: String): String = SCOPE_WORDS.firstOrNull { it.first == scope }?.second ?: scope

    /**
     * An ask in words (core's SignInAsk): its row's [line] over [asks]; its sheet's [title], then [approving], its code
     * with [codeLine]; [asksFor] each scope asked in words; and whether this phone may approve it ([mayApprove]).
     */
    data class Ask(
        val line: String,
        val title: String,
        val asksFor: List<String>,
        val asks: String,
        val approving: String,
        val codeLine: String,
        val mayApprove: Boolean,
    )

    /** A pending row of GET /api/pairings as a signed-in device's ask, for a phone holding [holds] (null: not said yet,
     * so the node decides); null for a device asking to join (no via). */
    fun of(row: Json, holds: List<String>?): Ask? {
        val via = row["via"].string ?: return null
        val name = row["name"].string ?: "A device"
        val provider = PROVIDER[via] ?: via
        val scopes = row["scopes"].list.mapNotNull { it.string }
        val asksFor = scopes.map(::scopeWords)
        val plain = asksFor.joinToString(" · ")
        return Ask(
            line = "$name signed in with $provider",
            title = "$name asks for full access",
            asksFor = asksFor,
            asks = "Asks for: $plain",
            approving = "Signed in with $provider; it has the everyday permissions. Approving also lets it: $plain.",
            codeLine = "Approve only if $name shows exactly this code.",
            mayApprove = holds == null || holds.containsAll(scopes),
        )
    }
}
