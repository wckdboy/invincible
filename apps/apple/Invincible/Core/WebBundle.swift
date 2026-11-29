import CryptoKit
import Foundation

/**
 * The node's web app as the node signs it (core's web-bundle.ts; the Mac shell's fourth check of 28 November 2026, M1, and
 * the lead's word that day: trust content, not connections). The Mac app serves the page's code itself, never through
 * WebKit's network: each file fetched by its own client once the node proved itself, and held to this bundle, which the
 * node signs with its identity key as it bundles its web app. A bundle is taken only as the node this device pinned signed
 * it, and each file only with the SHA-256 the bundle gives it, so whatever answers at the node's address can't change a
 * byte of the page. Held to core's verdicts by the parity vectors' webBundle. It says when the node built it (`built`), so
 * this device keeps the newest it took from each node and takes nothing built before it (PageFiles; the fifth check's P2).
 */
struct WebBundle: Equatable, Sendable {
    struct File: Equatable, Sendable {
        /// What it is served as: signed with it, so nothing on the way serves one kind of file as another.
        let type: String
        /// The SHA-256 of its bytes, base64url.
        let sha256: String
        let size: Int

        /// Whether `data` is this file's bytes.
        func holds(_ data: Data) -> Bool {
            data.count == size && Data(SHA256.hash(data: data)).base64URLEncodedString() == sha256
        }
    }

    /// What the node signs: this label, a line, and the bundle as canonical JSON.
    static let domain = "invincible-web/v1"
    /// Where a node answers with it (core's routes.webBundle).
    static let path = "/api/web/bundle"

    /// The node that bundled it, whose key signs it.
    let node: String
    /// Each file by its path.
    let files: [String: File]
    /// When the node built it, in ms since 1970 (0: a node from before, which says no time), signed with the rest.
    let built: Int

    init(node: String, files: [String: File], built: Int = 0) {
        self.node = node
        self.files = files
        self.built = built
    }

    /// The bundle, when `answer` (the node's: `{ bundle, sig }`) is one `node` signed, as core's verifyWebBundle takes it:
    /// Ed25519's strict signature, written only as its bytes encode it, over the bundle as it came (a later node's fields
    /// are signed too), by the node's key, itself held to the strict rule; the bundle naming that node, of this version,
    /// its files by plain paths, each with a type, a SHA-256 and a whole size. Nil otherwise: no page.
    static func verified(_ answer: Data, node: String) -> WebBundle? {
        // (Read strictly: a key twice is no answer, as core's verifyWebBundleText has it: the sixth check's I1.)
        guard let value = JSONValue.strict(answer), case .object(let top) = value,
              case .object(let bundle)? = top["bundle"], case .string(let sig)? = top["sig"] else { return nil }
        let id = String(node.dropFirst(2))
        guard NodeProof.isNode(node), let key = Data(base64URLEncoded: id), key.base64URLEncodedString() == id,
              let signature = Data(base64URLEncoded: sig), signature.count == 64, signature.base64URLEncodedString() == sig,
              let canonical = CanonicalJSON.value(.object(bundle)),
              Ed25519Strict.verify(signature: signature, message: Data("\(domain)\n\(canonical)".utf8), publicKey: key) else { return nil }
        guard case .number(let version)? = bundle["v"], version == 1, case .string(let named)? = bundle["node"], named == node,
              case .object(let listed)? = bundle["files"] else { return nil }
        // (When it was built: a whole number of ms since 1970, as a double holds it exactly; none from a node before.)
        var built = 0
        if let said = bundle["built"] {
            guard case .number(let ms) = said, ms >= 0, ms.rounded() == ms, ms <= 9_007_199_254_740_991 else { return nil }
            built = Int(ms)
        }
        var files: [String: File] = [:]
        for (path, entry) in listed {
            guard isPath(path), case .object(let fields) = entry, case .string(let type)? = fields["type"], (1...200).contains(type.count),
                  case .string(let sha256)? = fields["sha256"], sha256.utf8.count == 43, sha256.utf8.allSatisfy(Base64URL.isCharacter),
                  case .number(let size)? = fields["size"], size >= 0, size.rounded() == size, size <= 9_007_199_254_740_991 else { return nil }
            files[path] = File(type: type, sha256: sha256, size: Int(size))
        }
        return WebBundle(node: node, files: files, built: built)
    }

    /// A node's web app built before the newest this Mac took from it (PageFiles), said as itself: never as a node that
    /// can't be reached (the sixth check's L4).
    struct Older: LocalizedError {
        var errorDescription: String? {
            "This node's web app is older than one this Mac already took, so it isn't opened. If your node was set up anew, forget this Mac and pair again."
        }
    }

    /// Where the newest web app `device` took from `node` is kept (when the node built it): its floor, that device's.
    static func floorKey(device: String, node: String) -> String { "\(floorPrefix)\(device).\(node)" }
    private static let floorPrefix = "sh.invincible.bot.web-app-built."

    /// `device`'s floors forgotten: forgotten, or paired again (a new device), it takes its node's web app as at first (the
    /// sixth check's L4: a floor set by a node whose clock ran ahead, or one set up anew, had no way back).
    static func forgetFloors(device: String, _ defaults: UserDefaults = .standard) {
        let its = "\(floorPrefix)\(device)."
        for key in defaults.dictionaryRepresentation().keys where key.hasPrefix(its) { defaults.removeObject(forKey: key) }
    }

    /// core's WEB_BUNDLE_PATH: from the root, only characters a URL carries as they are, never an empty part, and never
    /// one that is `.` or `..`.
    static func isPath(_ path: String) -> Bool {
        guard path.hasPrefix("/"), path.utf8.count <= 201,
              path.utf8.allSatisfy({ (0x41...0x5A).contains($0) || (0x61...0x7A).contains($0) || (0x30...0x39).contains($0) || $0 == 0x2E || $0 == 0x5F || $0 == 0x2D || $0 == 0x2F }) else { return false }
        guard !path.contains("//") else { return false }
        // (A part may be empty only at the end: a path to a folder, as "/" is.)
        let parts = path.dropFirst().split(separator: "/", omittingEmptySubsequences: false)
        return parts.indices.allSatisfy { parts[$0].isEmpty ? $0 == parts.count - 1 : parts[$0] != "." && parts[$0] != ".." }
    }
}

extension CanonicalJSON {
    /// Any JSON value as core's `canonical` writes it: object keys sorted by UTF-16 code units, no whitespace, strings as
    /// `JSON.stringify` escapes them. A number is written only when it is whole and exact (within ±2⁵³, as JavaScript
    /// writes it, -0 as 0); one that isn't (a fraction, or past what a double holds exactly) gives nil: what can't be
    /// written as core would is nothing to check a signature over.
    static func value(_ value: JSONValue) -> String? {
        switch value {
        case .null: return "null"
        case .bool(let bool): return bool ? "true" : "false"
        case .string(let string): return quoted(string)
        case .number(let number):
            guard number.isFinite, number.rounded() == number, abs(number) <= 9_007_199_254_740_991 else { return nil }
            return number == 0 ? "0" : String(Int64(number))
        case .array(let items):
            var parts: [String] = []
            for item in items {
                guard let part = Self.value(item) else { return nil }
                parts.append(part)
            }
            return "[" + parts.joined(separator: ",") + "]"
        case .object(let object):
            var parts: [String] = []
            for key in object.keys.sorted(by: { $0.utf16.lexicographicallyPrecedes($1.utf16) }) {
                guard let part = Self.value(object[key]!) else { return nil }
                parts.append("\(quoted(key)):\(part)")
            }
            return "{" + parts.joined(separator: ",") + "}"
        }
    }
}
