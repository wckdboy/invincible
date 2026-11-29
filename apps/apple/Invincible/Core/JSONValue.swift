import Foundation

/// Any JSON value: for what the app shows as it came (an approval's arguments) or checks field by field (an agent's
/// saved look), never trusting its shape.
enum JSONValue: Decodable, Equatable, Sendable {
    case null
    case bool(Bool)
    case number(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    init(from decoder: any Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let bool = try? container.decode(Bool.self) {
            self = .bool(bool)
        } else if let number = try? container.decode(Double.self) {
            self = .number(number)
        } else if let string = try? container.decode(String.self) {
            self = .string(string)
        } else if let array = try? container.decode([JSONValue].self) {
            self = .array(array)
        } else {
            self = .object(try container.decode([String: JSONValue].self))
        }
    }

    /// A string as it is; anything else as compact JSON, to be read.
    var text: String {
        switch self {
        case .string(let string): string
        default: (try? JSONSerialization.data(withJSONObject: any, options: [.fragmentsAllowed, .sortedKeys, .withoutEscapingSlashes])).map { String(decoding: $0, as: UTF8.self) } ?? ""
        }
    }

    private var any: Any {
        switch self {
        case .null: NSNull()
        case .bool(let bool): bool
        case .number(let number): number.rounded() == number && abs(number) < 1e15 ? Int(number) as Any : number
        case .string(let string): string
        case .array(let array): array.map(\.any)
        case .object(let object): object.mapValues(\.any)
        }
    }
}

/// Sent back as it came: a loop it drafted (its task and what wakes it) is added as it was drafted.
extension JSONValue: Encodable {
    func encode(to encoder: any Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .null: try container.encodeNil()
        case .bool(let bool): try container.encode(bool)
        case .number(let number): try container.encode(number)
        case .string(let string): try container.encode(string)
        case .array(let array): try container.encode(array)
        case .object(let object): try container.encode(object)
        }
    }
}

extension JSONValue {
    /// An object's member by its name (nil: none, or not an object).
    subscript(_ key: String) -> JSONValue? { if case .object(let object) = self { object[key] } else { nil } }
    var string: String? { if case .string(let string) = self { string } else { nil } }
    var bool: Bool? { if case .bool(let bool) = self { bool } else { nil } }
    var array: [JSONValue]? { if case .array(let array) = self { array } else { nil } }
    var object: [String: JSONValue]? { if case .object(let object) = self { object } else { nil } }
}

extension JSONValue {
    /// `data` read as JSON, as JSONDecoder reads it, except that an object with a key twice (compared once its escapes are
    /// read) is no JSON: JSONDecoder takes such a key's first value and JavaScript's JSON.parse its last, so what a signed
    /// answer says must be one thing to both (the sixth check's I1). Nil: not JSON, or a key twice.
    static func strict(_ data: Data) -> JSONValue? {
        var reader = StrictJSON(bytes: [UInt8](data))
        return reader.document()
    }
}

/// JSON read strictly (JSONValue.strict), as core's parseStrictJson reads it (json-strict.ts; the Mac shell's seventh check,
/// I3, made the two agree): RFC 8259's grammar; a string's escapes read, each \u's four characters hex digits (no sign) and
/// a lone surrogate refused; nesting at most 512 deep; no number past what a double holds; and no object with a key twice,
/// keys compared by their UTF-16 code units, as JavaScript compares them, so one character spelled two ways (é, and e with
/// its accent apart) is two keys. (The object it gives keeps such keys as Swift's String does, one: only where a signature
/// covers it could that change what is read, and there the signature, made over the text's own keys, no longer holds.)
private struct StrictJSON {
    let bytes: [UInt8]
    var at = 0
    var depth = 0

    mutating func document() -> JSONValue? {
        skip()
        guard let value = value() else { return nil }
        skip()
        return at == bytes.count ? value : nil
    }

    private mutating func skip() {
        while at < bytes.count, bytes[at] == 0x20 || bytes[at] == 0x09 || bytes[at] == 0x0A || bytes[at] == 0x0D { at += 1 }
    }

    private mutating func value() -> JSONValue? {
        guard at < bytes.count, depth < 512 else { return nil }
        switch bytes[at] {
        case UInt8(ascii: "{"): return object()
        case UInt8(ascii: "["): return array()
        case UInt8(ascii: "\""): return string().map(JSONValue.string)
        case UInt8(ascii: "t"): return literal("true", .bool(true))
        case UInt8(ascii: "f"): return literal("false", .bool(false))
        case UInt8(ascii: "n"): return literal("null", .null)
        default: return number()
        }
    }

    private mutating func literal(_ word: String, _ value: JSONValue) -> JSONValue? {
        let spelled = Array(word.utf8)
        guard at + spelled.count <= bytes.count, Array(bytes[at..<at + spelled.count]) == spelled else { return nil }
        at += spelled.count
        return value
    }

    private mutating func object() -> JSONValue? {
        at += 1
        depth += 1
        defer { depth -= 1 }
        var fields: [String: JSONValue] = [:]
        var keys = Set<[UInt16]>()
        skip()
        if at < bytes.count, bytes[at] == UInt8(ascii: "}") {
            at += 1
            return .object(fields)
        }
        while true {
            skip()
            guard at < bytes.count, bytes[at] == UInt8(ascii: "\""), let key = string(), keys.insert(Array(key.utf16)).inserted else { return nil }
            skip()
            guard at < bytes.count, bytes[at] == UInt8(ascii: ":") else { return nil }
            at += 1
            skip()
            guard let value = value() else { return nil }
            fields[key] = value
            skip()
            guard at < bytes.count else { return nil }
            if bytes[at] == UInt8(ascii: ",") {
                at += 1
            } else if bytes[at] == UInt8(ascii: "}") {
                at += 1
                return .object(fields)
            } else {
                return nil
            }
        }
    }

    private mutating func array() -> JSONValue? {
        at += 1
        depth += 1
        defer { depth -= 1 }
        var items: [JSONValue] = []
        skip()
        if at < bytes.count, bytes[at] == UInt8(ascii: "]") {
            at += 1
            return .array(items)
        }
        while true {
            skip()
            guard let item = value() else { return nil }
            items.append(item)
            skip()
            guard at < bytes.count else { return nil }
            if bytes[at] == UInt8(ascii: ",") {
                at += 1
            } else if bytes[at] == UInt8(ascii: "]") {
                at += 1
                return .array(items)
            } else {
                return nil
            }
        }
    }

    /// A string, its quotes taken: its escapes read; nil for a control character in it, a bad escape or a lone surrogate.
    private mutating func string() -> String? {
        at += 1
        var units: [UInt16] = []
        var run: [UInt8] = []
        func flush() {
            units.append(contentsOf: String(decoding: run, as: UTF8.self).utf16)
            run.removeAll()
        }
        while at < bytes.count {
            let byte = bytes[at]
            if byte == UInt8(ascii: "\"") {
                at += 1
                flush()
                // (A lone surrogate is no character.)
                var check = units.makeIterator()
                var out = ""
                var decoder = UTF16()
                loop: while true {
                    switch decoder.decode(&check) {
                    case .scalarValue(let scalar): out.unicodeScalars.append(scalar)
                    case .emptyInput: break loop
                    case .error: return nil
                    }
                }
                return out
            }
            if byte < 0x20 { return nil }
            if byte != UInt8(ascii: "\\") {
                run.append(byte)
                at += 1
                continue
            }
            guard at + 1 < bytes.count else { return nil }
            flush()
            let escape = bytes[at + 1]
            at += 2
            switch escape {
            case UInt8(ascii: "\""): units.append(0x22)
            case UInt8(ascii: "\\"): units.append(0x5C)
            case UInt8(ascii: "/"): units.append(0x2F)
            case UInt8(ascii: "b"): units.append(0x08)
            case UInt8(ascii: "f"): units.append(0x0C)
            case UInt8(ascii: "n"): units.append(0x0A)
            case UInt8(ascii: "r"): units.append(0x0D)
            case UInt8(ascii: "t"): units.append(0x09)
            case UInt8(ascii: "u"):
                // (Four hex digits, each one: UInt16(_:radix:) would take a sign where a digit goes, "\u+041" as A.)
                guard at + 4 <= bytes.count else { return nil }
                var unit: UInt16 = 0
                for byte in bytes[at..<at + 4] {
                    guard let digit = Self.hexDigit(byte) else { return nil }
                    unit = unit << 4 | digit
                }
                units.append(unit)
                at += 4
            default: return nil
            }
        }
        return nil
    }

    /// A hex digit's value, or nil for any other byte.
    private static func hexDigit(_ byte: UInt8) -> UInt16? {
        switch byte {
        case 0x30...0x39: UInt16(byte - 0x30)
        case 0x41...0x46: UInt16(byte - 0x41 + 10)
        case 0x61...0x66: UInt16(byte - 0x61 + 10)
        default: nil
        }
    }

    /// A number as RFC 8259 writes one, read as JSONDecoder reads it, a Double.
    private mutating func number() -> JSONValue? {
        let start = at
        func digits() -> Int {
            let from = at
            while at < bytes.count, (0x30...0x39).contains(bytes[at]) { at += 1 }
            return at - from
        }
        if at < bytes.count, bytes[at] == UInt8(ascii: "-") { at += 1 }
        guard at < bytes.count else { return nil }
        if bytes[at] == UInt8(ascii: "0") {
            at += 1
        } else if digits() == 0 {
            return nil
        }
        if at < bytes.count, bytes[at] == UInt8(ascii: ".") {
            at += 1
            guard digits() > 0 else { return nil }
        }
        if at < bytes.count, bytes[at] == UInt8(ascii: "e") || bytes[at] == UInt8(ascii: "E") {
            at += 1
            if at < bytes.count, bytes[at] == UInt8(ascii: "+") || bytes[at] == UInt8(ascii: "-") { at += 1 }
            guard digits() > 0 else { return nil }
        }
        guard let number = Double(String(decoding: bytes[start..<at], as: UTF8.self)), number.isFinite else { return nil }
        return .number(number)
    }
}
