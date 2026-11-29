import Foundation
import Testing
@testable import Invincible

/// The node's web app as it signs it (Core/WebBundle.swift), held to core's verdicts by the parity vectors' webBundle (the
/// Mac shell's fourth check of 28 November 2026, M1): which bundles are taken from the pinned node, the signing input
/// exactly, each file's SHA-256, and which paths are paths.
struct WebBundleTests {
    private let vectors = Vectors.shared.webBundle

    @Test func eachBundleIsTakenOrRefusedAsCoreJudgesIt() throws {
        #expect(vectors.domain == WebBundle.domain)
        #expect(vectors.cases.contains { $0.takes } && vectors.cases.contains { !$0.takes })
        for item in vectors.cases {
            let answer = try JSONEncoder().encode(item.signed)
            #expect((WebBundle.verified(answer, node: item.pinned) != nil) == item.takes, "\(item.name)")
        }
    }

    // The fifth check's P2: when the node built it, as core signs it; a node from before says no time, read as 0.
    @Test func whenTheNodeBuiltItIsReadAsCoreWritesIt() throws {
        let signed = try #require(vectors.cases.first { $0.name == "as the node signed it" })
        #expect(WebBundle.verified(try JSONEncoder().encode(signed.signed), node: signed.pinned)?.built == vectors.built)
        let before = try #require(vectors.cases.first { $0.name == "a node from before, which says no time, signed" })
        #expect(WebBundle.verified(try JSONEncoder().encode(before.signed), node: before.pinned)?.built == 0)
    }

    // The sixth check's I1: a key twice was read as its first by JSONDecoder and as its last by JavaScript. Read strictly on
    // both sides, an answer with a key twice is none, however the key is spelled.
    @Test func anAnswerWithAKeyTwiceIsNoneAsCoreJudgesIt() throws {
        #expect(vectors.texts.contains { $0.takes } && vectors.texts.contains { !$0.takes })
        for item in vectors.texts {
            #expect((WebBundle.verified(Data(item.text.utf8), node: item.pinned) != nil) == item.takes, "\(item.name)")
        }
    }

    @Test func theSigningInputIsCoresByteForByte() throws {
        let signed = try #require(vectors.cases.first { $0.name == "as the node signed it" })
        guard case .object(let top) = signed.signed, let bundle = top["bundle"] else { Issue.record("no bundle"); return }
        #expect("\(WebBundle.domain)\n\(try #require(CanonicalJSON.value(bundle)))" == vectors.signingInput)
    }

    @Test func eachFileIsHeldToItsSHA256() throws {
        let signed = try #require(vectors.cases.first { $0.name == "as the node signed it" })
        let bundle = try #require(WebBundle.verified(try JSONEncoder().encode(signed.signed), node: signed.pinned))
        for file in vectors.files {
            let bytes = try #require(Data(base64URLEncoded: file.bytes))
            let listed = try #require(bundle.files[file.path])
            #expect(listed.type == file.type && listed.sha256 == file.sha256)
            #expect(listed.holds(bytes), "\(file.path)")
            // A byte changed, one added or one taken away: not this file.
            var changed = bytes
            changed[changed.startIndex] ^= 1
            #expect(!listed.holds(changed), "\(file.path)")
            #expect(!listed.holds(bytes + Data([0])), "\(file.path)")
            #expect(!listed.holds(bytes.dropLast()), "\(file.path)")
        }
    }

    @Test func aPathIsAPathAsCoreSaysIt() {
        for item in vectors.paths { #expect(WebBundle.isPath(item.path) == item.ok, "\(item.path)") }
    }

    @Test func aNumberIsWrittenOnlyAsCoreWouldWriteIt() {
        #expect(CanonicalJSON.value(.number(71)) == "71")
        #expect(CanonicalJSON.value(.number(-0.0)) == "0")
        #expect(CanonicalJSON.value(.number(1_795_856_400_000)) == "1795856400000")
        #expect(CanonicalJSON.value(.number(1.5)) == nil)
        #expect(CanonicalJSON.value(.number(9_007_199_254_740_993)) == nil)
        #expect(CanonicalJSON.value(.object(["b": .bool(true), "a": .array([.null, .string("é\n")])])) == #"{"a":[null,"é\n"],"b":true}"#)
    }
}
