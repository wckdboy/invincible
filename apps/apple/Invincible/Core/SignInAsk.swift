import Foundation

/**
 * A device enrolled by signing in (Easy Connect), asking for what a sign-in never grants by itself, as every surface says
 * it in Needs you (core's sign-in-ask.ts, held by the vectors' signInAsks): never "asks to join" (it is in the fleet
 * already), and offered for approval only where this device holds every scope it asks for (the node refuses one that
 * doesn't, with a 403 in its own words).
 */
struct SignInAsk: Equatable, Sendable {
    /// Its row's line: "Ada's laptop signed in with Google".
    let line: String
    /// Its title (a sheet's): "Ada's laptop asks for full access".
    let title: String
    /// Each scope it asks for, in words, in the order asked.
    let asksFor: [String]
    /// Its row's second line: "Asks for: " and asksFor joined by " · ".
    let asks: String
    /// Under its title: what it has already, and what approving also lets it do.
    let approving: String
    /// Beside its code: "Approve only if Ada's laptop shows exactly this code."
    let codeLine: String
    /// This device holds every scope asked (or what it holds isn't known yet: the node decides).
    let mayApprove: Bool

    /// The sign-in providers by the names people know them by (core's SSO_PROVIDER_NAMES).
    static let providers = ["google": "Google", "cloudflare": "Cloudflare Access", "github": "GitHub"]

    /// What each scope lets a device do, in every surface's words, in the order offered (core's SCOPE_WORDS).
    static let scopeWords: [(scope: String, label: String)] = [
        ("chat", "Talk to your agent"),
        ("mind:read", "Read memory, fleet, models and activity"),
        ("mind:write", "Remember and forget"),
        ("vault:read", "See secret names (never values)"),
        ("vault:write", "Add, replace and delete keys"),
        ("brain:write", "Change providers, the roster, loops and connectors"),
        ("gateway:mint", "Mint scoped model-gateway tokens"),
        ("fleet:admin", "Invite, approve and revoke devices; decide approvals; dismiss alerts"),
        ("sandbox", "Create and use sandboxes"),
        ("connect", "Run connector tools (never see their keys)"),
    ]

    /// A scope in words, or as it is where it has none (one from a newer node).
    static func words(_ scope: String) -> String { scopeWords.first { $0.scope == scope }?.label ?? scope }

    /// A pending pairing row as a signed-in device's ask, for a device holding `holds` (nil: not known yet); nil for a
    /// device asking to join (no `via`). core's signInAsk.
    init?(name: String, via: String?, scopes: [String]?, holds: [String]?) {
        guard let via else { return nil }
        let provider = Self.providers[via] ?? via
        let asked = scopes ?? []
        asksFor = asked.map(Self.words)
        let plain = asksFor.joined(separator: " · ")
        line = "\(name) signed in with \(provider)"
        title = "\(name) asks for full access"
        asks = "Asks for: \(plain)"
        approving = "Signed in with \(provider); it has the everyday permissions. Approving also lets it: \(plain)."
        codeLine = "Approve only if \(name) shows exactly this code."
        mayApprove = holds.map { held in asked.allSatisfy(held.contains) } ?? true
    }
}
