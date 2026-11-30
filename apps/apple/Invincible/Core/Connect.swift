import CryptoKit
import Foundation

/*
 * Easy Connect, as `packages/core/src/connect.ts` defines it: a device joins by signing in with Google, GitHub or
 * Cloudflare Access where pairing uses an invite. It makes its own key first, signs the start and the finish of the
 * sign-in with it (`invincible-sso-start/v1`, `invincible-sso-finish/v1`), commits to a verifier at the start and shows
 * it at the finish, and checks the node's proof of its id both times (docs/SECURITY.md, "Easy Connect"). Held to core by
 * the parity vectors' `connect` (ConnectTests).
 */

/// A sign-in method a node may offer (core's SSO_PROVIDERS), in the order every app offers them.
enum SsoProvider: String, CaseIterable, Codable, Sendable {
    case google, cloudflare, github

    /// Its name, as the buttons say it ("Continue with GitHub").
    var title: String {
        switch self {
        case .google: "Google"
        case .cloudflare: "Cloudflare"
        case .github: "GitHub"
        }
    }
}

/// Why a provider's answer came back without a ticket (core's SsoCallbackErrorCode): a fixed list.
enum SsoCallbackError: String, Sendable, Equatable {
    case accessDenied = "access_denied"
    case expired
    case providerError = "provider_error"
    case notConfigured = "not_configured"
    case invalidState = "invalid_state"

    /// In plain words (the web's ssoErrorMessage, said to an app).
    var words: String {
        switch self {
        case .accessDenied: "That account isn't on this node's Easy Connect list, or the sign-in was declined."
        case .expired: "That sign-in expired before it finished, or Cloudflare Access reused a token from an earlier sign-in: set this path's Access application to 'No duration, expires immediately'. Try again."
        case .notConfigured: "That sign-in method isn't on for this node."
        case .invalidState: "That sign-in was already used, or didn't match this device. Start again."
        case .providerError: "The sign-in service answered with an error. Try again, or use an invite."
        }
    }
}

enum Connect {
    static let startDomain = "invincible-sso-start/v1"
    static let finishDomain = "invincible-sso-finish/v1"
    /// How long a sign-in lasts from its start, and its ticket from the provider's answer (core's SSO_TX_TTL_MS,
    /// SSO_TICKET_TTL_MS).
    static let txTtlMs: Double = 5 * 60_000
    static let ticketTtlMs: Double = 90_000
    /// What a sign-in never grants by itself: these wait for your approval from another device (SSO_APPROVAL_SCOPES).
    static let approvalScopes = ["fleet:admin", "vault:write", "brain:write"]
    /// Where the node sends an app's sign-in back: `invincible://sso-callback?tx=…&ticket=…&origin=…` (returnTo "native").
    static let callbackScheme = "invincible"
    static let returnTo = "native"

    /// What a device signs to start a sign-in (core's SsoStartFields).
    struct StartFields: Equatable, Sendable {
        let provider: SsoProvider
        let device: String
        let name: String
        let returnTo: String
        var loopbackPort: Int? = nil
        let clientCommitment: String
        let challenge: String
        let ts: Int64
    }

    /// The bytes the start is signed over: its fields as core's `canonical` writes them, after the domain (core's
    /// ssoStartSigningInput). `loopbackPort` only where there is one.
    static func startSigningInput(_ fields: StartFields) -> Data {
        var object: [String: JSONValue] = [
            "provider": .string(fields.provider.rawValue),
            "device": .string(fields.device),
            "name": .string(fields.name),
            "returnTo": .string(fields.returnTo),
            "clientCommitment": .string(fields.clientCommitment),
            "challenge": .string(fields.challenge),
            "ts": .number(Double(fields.ts)),
        ]
        if let port = fields.loopbackPort { object["loopbackPort"] = .number(Double(port)) }
        return Data("\(startDomain)\n\(CanonicalJSON.value(.object(object)) ?? "")".utf8)
    }

    /// The bytes the finish is signed over (core's ssoFinishSigningInput): the ticket only by its hash, and the node the
    /// start proved, so a finish for another node is refused there.
    static func finishSigningInput(tx: String, ticketHash: String, device: String, node: String, challenge: String, ts: Int64) -> Data {
        let object: [String: JSONValue] = [
            "tx": .string(tx), "ticketHash": .string(ticketHash), "device": .string(device), "node": .string(node),
            "challenge": .string(challenge), "ts": .number(Double(ts)),
        ]
        return Data("\(finishDomain)\n\(CanonicalJSON.value(.object(object)) ?? "")".utf8)
    }

    /// An address in words: its host in full, and its port where it has one ("keep.example.test", "127.0.0.1:7778").
    static func place(_ origin: URL) -> String {
        let host = origin.host(percentEncoded: false) ?? origin.absoluteString
        let named = host.contains(":") ? "[\(host)]" : host
        return origin.port.map { "\(named):\($0)" } ?? named
    }

    /// SHA-256 of the text's UTF-8, in base64url (core's sha256B64u): the verifier's commitment, the ticket's hash.
    static func sha256(_ text: String) -> String { Data(SHA256.hash(data: Data(text.utf8))).base64URLEncodedString() }

    /// A fresh verifier: 32 random bytes in base64url. Only its commitment goes with the start.
    static func verifier() -> String {
        var random = SystemRandomNumberGenerator()
        return Data((0..<32).map { _ in UInt8.random(in: .min ... .max, using: &random) }).base64URLEncodedString()
    }

    /// core's DeviceName, which the node holds a start's name to: 1 to 64 UTF-16 units, no control characters, line
    /// separators or bidirectional overrides. Anything else is dropped, and the rest kept to 64 units.
    static func deviceName(_ text: String) -> String {
        var out = String.UnicodeScalarView()
        var units = 0
        for scalar in text.unicodeScalars where !JS.isControl(scalar) && !(0x2028...0x2029).contains(scalar.value) && !(0x202A...0x202E).contains(scalar.value) && !(0x2066...0x2069).contains(scalar.value) {
            let size = scalar.utf16.count
            if units + size > 64 { break }
            out.append(scalar)
            units += size
        }
        return JS.trim(String(out))
    }
}

/**
 * An invite link, a Quick Connect link or an app's sign-in callback, read as core's parseConnectLink reads it, the same
 * text giving the same answer (ConnectTests holds it to core's link vectors): http only to loopback (127.0.0.1,
 * localhost, [::1]; never an emulator's 10.0.2.2), no user in an address, no path, no second copy of a parameter.
 *
 * Its hosts are a strict part of what core's URL parser takes: names of ASCII letters, digits, `-`, `_` and `.`, dotted
 * IPv4 as written, and [::1]. A host core would first rewrite (an internationalised name, IPv4 in another form, any other
 * IPv6, a name that holds a `%`) is refused here, never read otherwise.
 */
enum ConnectLink: Equatable, Sendable {
    /// A one-time invite (`gi1.…`) and the node's address the link names (nil: the invite's own endpoint).
    case invite(invite: String, origin: String?)
    /// A node's address, to sign in to (and the provider the link chose, if it chose one). It carries no secret.
    case connect(origin: String, provider: SsoProvider?)
    /// The node's answer to an app's sign-in: its ticket, or why there is none, and the node's own address (`origin`, as
    /// an origin is written; nil where it named none), which SignIn takes it only from.
    case ssoCallback(tx: String, ticket: String?, error: SsoCallbackError?, origin: String?)

    /// Whether joining takes it (scanned, pasted, opened): an invite, or a node's address; never an app's callback.
    var joins: Bool {
        if case .ssoCallback = self { return false }
        return true
    }

    static func parse(_ raw: String) -> ConnectLink? {
        let trimmed = JS.trim(raw)
        guard !trimmed.isEmpty, trimmed.utf16.count <= 4096, !trimmed.unicodeScalars.contains(where: JS.isControl) else { return nil }
        let text = Array(trimmed.unicodeScalars)

        // A bare invite.
        if JS.starts(text, "gi1.") { return bareInvite(trimmed, origin: nil) }

        // The app's own scheme.
        if JS.starts(text, "invincible:", caseless: true) {
            let rest = Array(text.dropFirst(11))
            let restText = JS.string(rest)
            // A carried invite link (`invincible:https://<origin>/#pair=gi1.…`), and only that.
            if JS.starts(rest, "https://", caseless: true) || JS.starts(rest, "http://", caseless: true) {
                let carried = http(rest)
                guard case .invite? = carried else { return nil }
                return carried
            }
            // A bare invite after it (`invincible:gi1.…`).
            if JS.starts(rest, "gi1.") { return bareInvite(restText, origin: nil) }
            // `invincible://<host>[/][?query][#fragment]`
            guard JS.starts(rest, "//"), let parts = Parts(Array(rest.dropFirst(2))) else { return nil }
            let authority = JS.string(parts.authority)
            guard !parts.authority.contains("@"), !parts.authority.contains(":") else { return nil }
            let host = authority.lowercased()
            let query = parts.query.map { Form(JS.string($0)) }
            let fragment = parts.fragment.map { Form(JS.string($0)) }

            if JS.same(host, "sso-callback") {
                guard let params = (query.map { $0.count > 0 } ?? false) ? query : fragment else { return nil }
                let tx = params.one("tx"), ticket = params.one("ticket"), error = params.one("error"), named = params.one("origin")
                guard case .value(let id) = tx, !id.isEmpty, ticket != .duplicate, error != .duplicate, named != .duplicate, JS.isB64u(id, length: 32) else { return nil }
                // The node's own address, written as an origin is; one that isn't an origin refuses the whole answer.
                var origin: String?
                if case .value(let raw) = named {
                    guard let strict = strictOrigin(raw) else { return nil }
                    origin = strict
                }
                switch (ticket, error) {
                case (.value(let given), .absent):
                    return JS.isB64u(given, length: 43) ? ConnectLink.ssoCallback(tx: id, ticket: given, error: nil, origin: origin) : nil
                case (.absent, .value(let code)):
                    return SsoCallbackError(rawValue: code).map { ConnectLink.ssoCallback(tx: id, ticket: nil, error: $0, origin: origin) }
                default:
                    return nil
                }
            }

            if JS.same(host, "connect") {
                guard let params = (query.map { $0.count > 0 } ?? false) ? query : fragment else { return nil }
                guard case .value(let raw) = params.one("origin"), !raw.isEmpty, let origin = strictOrigin(raw) else { return nil }
                switch params.one("provider") {
                case .duplicate: return nil
                case .absent: return .connect(origin: origin, provider: nil)
                case .value(let named): return SsoProvider(rawValue: named).map { ConnectLink.connect(origin: origin, provider: $0) }
                }
            }

            if JS.same(host, "pair") {
                let found = [query?.one("invite"), query?.one("pair"), fragment?.one("pair"), fragment?.one("invite")].map { $0 ?? .absent }
                guard !found.contains(.duplicate) else { return nil }
                let token = found.lazy.compactMap(\.value).first
                guard let token, !token.isEmpty else { return nil }
                let origins = [query?.one("origin"), fragment?.one("origin")].map { $0 ?? .absent }
                guard !origins.contains(.duplicate) else { return nil }
                var origin: String?
                if let raw = origins.lazy.compactMap(\.value).first {
                    guard let strict = strictOrigin(raw) else { return nil }
                    origin = strict
                }
                return bareInvite(token, origin: origin)
            }
            return nil
        }

        // A web address, or an invite link at one.
        if JS.starts(text, "https://", caseless: true) || JS.starts(text, "http://", caseless: true) { return http(text) }
        return nil
    }

    /// `^(https?)://([^/?#\\]+)(/?)(?:(\?[^#]*))?(?:(#.*))?$`, case aside in its scheme (core's parseHttpConnectLink).
    private static func http(_ text: [Unicode.Scalar]) -> ConnectLink? {
        let schemeLength = JS.starts(text, "https://", caseless: true) ? 5 : JS.starts(text, "http://", caseless: true) ? 4 : 0
        guard schemeLength > 0, let parts = Parts(Array(text.dropFirst(schemeLength + 3))) else { return nil }
        guard let origin = strictOrigin(JS.string(Array(text.prefix(schemeLength))) + "://" + JS.string(parts.authority)) else { return nil }
        let query = parts.query.map { Form(JS.string($0)) }
        let queried = (query?.count ?? 0) > 0

        if let hash = parts.fragment.map(JS.string) {
            if JS.same(hash, "connect") { return queried ? nil : .connect(origin: origin, provider: nil) }
            let params = Form(hash)
            switch params.one("pair") {
            case .duplicate: return nil
            case .value(let token): return queried ? nil : bareInvite(token, origin: origin)
            case .absent: break
            }
            if JS.starts(Array(hash.unicodeScalars), "connect&") {
                if queried { return nil }
                switch params.one("provider") {
                case .duplicate, .absent: return nil
                case .value(let named): return SsoProvider(rawValue: named).map { ConnectLink.connect(origin: origin, provider: $0) }
                }
            }
            return nil
        }
        if let query {
            guard query.count == 1, case .value(let token) = query.one("pair"), !token.isEmpty else { return nil }
            return bareInvite(token, origin: origin)
        }
        return .connect(origin: origin, provider: nil)
    }

    /// `gi1.` and base64url, an invite that decodes (core's parseBareInvite).
    private static func bareInvite(_ token: String, origin: String?) -> ConnectLink? {
        let scalars = Array(token.unicodeScalars)
        guard JS.starts(scalars, "gi1."), scalars.count > 4, scalars.dropFirst(4).allSatisfy({ $0.isASCII && Base64URL.isCharacter(UInt8($0.value)) }),
              (try? Invite.decode(token)) != nil else { return nil }
        return .invite(invite: token, origin: origin)
    }

    /// An address with nothing after its host and port: https, or http to loopback (core's parseStrictOrigin), written as a
    /// URL's origin is (its scheme and host in lower case, a default port left out). Nil for anything else.
    static func strictOrigin(_ raw: String) -> String? {
        let trimmed = JS.trim(raw)
        guard !trimmed.isEmpty, trimmed.utf16.count <= 256 else { return nil }
        let text = Array(trimmed.unicodeScalars)
        guard !text.contains(where: { JS.isControl($0) || JS.isSpace($0) || "\\@?#".unicodeScalars.contains($0) }) else { return nil }
        let https = JS.starts(text, "https://", caseless: true)
        guard https || JS.starts(text, "http://", caseless: true) else { return nil }
        var authority = Array(text.dropFirst(https ? 8 : 7))
        if authority.last == "/" { authority.removeLast() }
        guard !authority.isEmpty, !authority.contains("/") else { return nil }

        // Its host, and its port (none where it is the scheme's own).
        var host: String
        var portText: [Unicode.Scalar]?
        if authority.first == "[" {
            guard let close = authority.firstIndex(of: "]") else { return nil }
            host = JS.string(Array(authority[...close])).lowercased()
            let after = Array(authority[(close + 1)...])
            if !after.isEmpty {
                guard after.first == ":" else { return nil }
                portText = Array(after.dropFirst())
            }
            // Only the loopback address, as a URL writes it.
            guard host == "[::1]" else { return nil }
        } else {
            let colon = authority.firstIndex(of: ":")
            let name = colon.map { Array(authority[..<$0]) } ?? authority
            if let colon { portText = Array(authority[(colon + 1)...]) }
            guard let plain = plainHost(name) else { return nil }
            host = plain
        }
        var port: Int?
        if let portText, !portText.isEmpty {
            // Digits alone, leading zeros and all, up to 65535.
            let digits = portText.drop { $0 == "0" }
            guard portText.allSatisfy({ ("0"..."9").contains($0) }), digits.count <= 5, let number = Int(digits.isEmpty ? "0" : JS.string(Array(digits))), number <= 65535 else { return nil }
            port = number == (https ? 443 : 80) ? nil : number
        }
        let loopback = ["127.0.0.1", "localhost", "::1", "[::1]"].contains(host)
        guard https || loopback else { return nil }
        return (https ? "https://" : "http://") + host + (port.map { ":\($0)" } ?? "")
    }

    /// A host name as a URL keeps it, in lower case: ASCII letters, digits, `-`, `_` and `.`, its first label not empty,
    /// none punycode, and IPv4 only as four decimal numbers written plainly. Nil for the rest.
    private static func plainHost(_ name: [Unicode.Scalar]) -> String? {
        guard !name.isEmpty, name.allSatisfy({ $0.isASCII }) else { return nil }
        let lower = JS.string(name).lowercased()
        guard lower.unicodeScalars.allSatisfy({ ("a"..."z").contains($0) || ("0"..."9").contains($0) || $0 == "-" || $0 == "_" || $0 == "." }) else { return nil }
        var labels = lower.split(separator: ".", omittingEmptySubsequences: false).map(String.init)
        let trailingDot = labels.count > 1 && labels.last == ""
        if trailingDot { labels.removeLast() }
        guard labels.first != "", !labels.contains(where: { $0.hasPrefix("xn--") }) else { return nil }
        // A URL reads a host whose last label is a number as IPv4: taken only as written plainly.
        let last = labels.last!
        let numeric = (!last.isEmpty && last.allSatisfy { ("0"..."9").contains($0) }) || last.hasPrefix("0x")
        if numeric {
            guard !trailingDot, labels.count == 4, labels.allSatisfy({ label in
                !label.isEmpty && label.count <= 3 && label.allSatisfy { ("0"..."9").contains($0) } && (label == "0" || !label.hasPrefix("0")) && Int(label)! <= 255
            }) else { return nil }
        }
        return lower
    }

    /// The parts after a scheme's `//`: `([^/?#\\]+)(/?)(?:(\?[^#]*))?(?:(#.*))?$`.
    private struct Parts {
        let authority: [Unicode.Scalar]
        /// Without its `?` (nil: no `?`).
        let query: [Unicode.Scalar]?
        /// Without its `#` (nil: no `#`).
        let fragment: [Unicode.Scalar]?

        init?(_ text: [Unicode.Scalar]) {
            var at = 0
            while at < text.count, !"/?#\\".unicodeScalars.contains(text[at]) { at += 1 }
            guard at > 0 else { return nil }
            authority = Array(text[..<at])
            if at < text.count, text[at] == "/" { at += 1 }
            if at < text.count, text[at] == "?" {
                let start = at + 1
                at = start
                while at < text.count, text[at] != "#" { at += 1 }
                query = Array(text[start..<at])
            } else {
                query = nil
            }
            if at < text.count, text[at] == "#" {
                let rest = Array(text[(at + 1)...])
                // (JavaScript's `.` takes no line terminator.)
                guard !rest.contains(where: { [0x0A, 0x0D, 0x2028, 0x2029].contains($0.value) }) else { return nil }
                fragment = rest
                at = text.count
            } else {
                fragment = nil
            }
            guard at == text.count else { return nil }
        }
    }

    /// A query or fragment read as the web's URLSearchParams reads one (application/x-www-form-urlencoded).
    private struct Form {
        enum One: Equatable {
            case absent, duplicate, value(String)

            var value: String? {
                if case .value(let value) = self { return value }
                return nil
            }
        }
        let pairs: [(name: String, value: String)]
        var count: Int { pairs.count }

        init(_ text: String) {
            var bytes = Array(text.utf8)
            if bytes.first == UInt8(ascii: "?") { bytes.removeFirst() }
            pairs = bytes.split(separator: UInt8(ascii: "&"), omittingEmptySubsequences: true).map { part in
                let equals = part.firstIndex(of: UInt8(ascii: "="))
                let name = equals.map { part[part.startIndex..<$0] } ?? part[...]
                let value = equals.map { part[part.index(after: $0)...] } ?? []
                return (name: Self.decode(name), value: Self.decode(value))
            }
        }

        /// core's singleParam: absent, there twice or more, or its one value.
        func one(_ name: String) -> One {
            let found = pairs.filter { JS.same($0.name, name) }
            return found.isEmpty ? .absent : found.count > 1 ? .duplicate : .value(found[0].value)
        }

        private static func decode(_ bytes: ArraySlice<UInt8>) -> String {
            var out: [UInt8] = []
            var at = bytes.startIndex
            while at < bytes.endIndex {
                let byte = bytes[at]
                if byte == UInt8(ascii: "+") {
                    out.append(0x20)
                } else if byte == UInt8(ascii: "%"), let high = hex(bytes, at + 1), let low = hex(bytes, at + 2) {
                    out.append(high << 4 | low)
                    at += 3
                    continue
                } else {
                    out.append(byte)
                }
                at += 1
            }
            return String(decoding: out, as: UTF8.self)
        }

        private static func hex(_ bytes: ArraySlice<UInt8>, _ at: Int) -> UInt8? {
            guard at < bytes.endIndex else { return nil }
            switch bytes[at] {
            case UInt8(ascii: "0")...UInt8(ascii: "9"): return bytes[at] - UInt8(ascii: "0")
            case UInt8(ascii: "a")...UInt8(ascii: "f"): return bytes[at] - UInt8(ascii: "a") + 10
            case UInt8(ascii: "A")...UInt8(ascii: "F"): return bytes[at] - UInt8(ascii: "A") + 10
            default: return nil
            }
        }
    }
}

/// What JavaScript means by these, so a text reads here as it does in core.
enum JS {
    /// String.prototype.trim's white space and line terminators.
    static func isSpace(_ scalar: Unicode.Scalar) -> Bool {
        switch scalar.value {
        case 0x09...0x0D, 0x20, 0xA0, 0x1680, 0x2000...0x200A, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF: true
        default: false
        }
    }

    /// `\p{Cc}`.
    static func isControl(_ scalar: Unicode.Scalar) -> Bool { scalar.value <= 0x1F || (0x7F...0x9F).contains(scalar.value) }

    static func trim(_ text: String) -> String {
        let scalars = Array(text.unicodeScalars)
        guard let first = scalars.firstIndex(where: { !isSpace($0) }), let last = scalars.lastIndex(where: { !isSpace($0) }) else { return "" }
        return string(Array(scalars[first...last]))
    }

    static func string(_ scalars: [Unicode.Scalar]) -> String {
        var view = String.UnicodeScalarView()
        view.append(contentsOf: scalars)
        return String(view)
    }

    /// Whether it begins with `prefix`, scalar by scalar (`caseless`: ASCII letters in either case, as a regex's `i`).
    static func starts(_ text: [Unicode.Scalar], _ prefix: String, caseless: Bool = false) -> Bool {
        let head = Array(prefix.unicodeScalars)
        guard text.count >= head.count else { return false }
        return zip(text, head).allSatisfy { a, b in
            a == b || (caseless && a.isASCII && b.isASCII && Character(a).lowercased() == Character(b).lowercased())
        }
    }

    /// `===`: the same UTF-16 units, never only the same characters.
    static func same(_ a: String, _ b: String) -> Bool { a.utf16.elementsEqual(b.utf16) }

    /// Exactly `length` base64url characters (core's TxId, B64u32).
    static func isB64u(_ text: String, length: Int) -> Bool {
        text.utf8.count == length && text.unicodeScalars.count == length && text.utf8.allSatisfy(Base64URL.isCharacter)
    }
}
