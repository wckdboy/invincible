import CoreGraphics
import Foundation
import SwiftUI
import Testing
@testable import Invincible

/*
 * An agent's glass (core's glass.ts) as this app reads and draws it: GlassData.swift held to the vectors' `glass` (its
 * shapes, path for path, and their bounds as this app parses them; its ramps; the Guardian's), AgentGlass held to core's
 * reading and rule, and its pictures: its paint inside its shape, nothing outside it, its blur from 40 pt.
 */
struct GlassTests {
    private final class Token {}

    struct Vectors: Decodable {
        struct Shape: Decodable {
            let id: String
            let name: String
            let family: String
            let kind: String
            let width: Double
            let smallWidth: Double
            let d: String
            let bounds: [Double]
        }
        struct Stops: Decodable, Equatable {
            let highlight: String
            let a: String
            let b: String
            let accent: String
            let deep: String
        }
        struct Ramp: Decodable {
            let id: String
            let name: String
            let light: Stops
            let dark: Stops
        }
        struct Pair: Decodable, Equatable {
            let color: Int
            let shape: Int
        }
        struct Read: Decodable {
            let id: String
            let profile: JSONValue?
            let glass: Pair
            let own: Bool
        }
        struct Given: Decodable {
            let id: String
            let seed: UInt32
            let glass: Pair
        }
        struct Chosen: Decodable {
            let id: String
            let others: [Pair]
            let chosen: JSONValue
            let glass: Pair
        }
        struct StateOf: Decodable {
            let state: String
            let glass: String
        }
        struct IBeam: Decodable {
            let glass: Shape
        }
        let shapes: [Shape]
        let ibeam: IBeam
        let ramps: [Ramp]
        let pearl: Ramp
        let states: [StateOf]
        let reads: [Read]
        let given: [Given]
        let chosen: [Chosen]
        let paint: JSONValue
        let glow: JSONValue
        let dot: JSONValue
        /// Its finish (core's GLASS_FINISH): the constants, then each ramp's glassFinish in the palette's order.
        let finish: JSONValue
        /// How a glass that waits on you knocks (core's GLASS_NUDGE), and when it does (nudgeNow), walked as an app keeps it
        /// from one drawing to the next.
        struct Nudge: Decodable { let every: Double; let ms: Double; let turn: Double; let turns: [Double]; let count: Int }
        struct Knock: Decodable { let state: String; let needs: Int; let knock: Bool }
        let nudge: Nudge
        let knocks: [Knock]
    }

    static let vectors: Vectors = {
        struct Root: Decodable { let glass: Vectors }
        let url = Bundle(for: Token.self).url(forResource: "core-vectors", withExtension: "json")!
        return try! JSONDecoder().decode(Root.self, from: Data(contentsOf: url)).glass
    }()

    private func stops(_ s: AgentGlass.Stops) -> Vectors.Stops { .init(highlight: s.highlight, a: s.a, b: s.b, accent: s.accent, deep: s.deep) }

    @Test func itsShapesAreCoresPathForPath() {
        let v = Self.vectors
        #expect(AgentGlass.shapes.count == v.shapes.count)
        for (mine, core) in zip(AgentGlass.shapes, v.shapes) {
            #expect(mine.id == core.id && mine.name == core.name && mine.family == core.family, "\(core.id)")
            #expect(mine.tube == (core.kind == "tube") && mine.width == core.width && mine.smallWidth == core.smallWidth, "\(core.id)")
            #expect(mine.d == core.d, "\(core.id)")
        }
        #expect(AgentGlass.ibeam.d == v.ibeam.glass.d && AgentGlass.ibeam.width == v.ibeam.glass.width)
    }

    @Test func itsPathsAreParsedToEveryPointCoreNames() {
        // Every point a path names lies within the bounds core gives it: its path's own box, to the hundredth.
        for (shape, core) in zip(AgentGlass.shapes + [AgentGlass.ibeam], Self.vectors.shapes + [Self.vectors.ibeam.glass]) {
            var points: [CGPoint] = []
            AgentGlass.path(shape.d).applyWithBlock { element in
                let e = element.pointee
                let count = switch e.type {
                case .moveToPoint, .addLineToPoint: 1
                case .addQuadCurveToPoint: 2
                case .addCurveToPoint: 3
                default: 0
                }
                for i in 0..<count { points.append(e.points[i]) }
            }
            let box = [points.map(\.x).min()!, points.map(\.y).min()!, points.map(\.x).max()!, points.map(\.y).max()!].map(Double.init)
            #expect(zip(box, core.bounds).allSatisfy { abs($0 - $1) < 0.005 }, "\(core.id): \(box) against \(core.bounds)")
            // And none left out: a point for every two of its numbers.
            let numbers = shape.d.replacingOccurrences(of: "-", with: " -").split(whereSeparator: { "MLCQZ ".contains($0) }).count
            #expect(points.count * 2 == numbers, "\(core.id): \(points.count) points of \(numbers) numbers")
        }
    }

    @Test func itsPaintItsGlowAndItsDotAreCores() {
        let v = Self.vectors
        func n(_ value: JSONValue?) -> Double? { if case .number(let x)? = value { x } else { nil } }
        func ns(_ value: JSONValue?) -> [Double] { (value?.array ?? []).compactMap(n) }
        let paint = v.paint
        #expect(ns(paint["blend"]?["from"]) == [0, 0] && ns(paint["blend"]?["to"]) == [100, 100])
        let accent = AgentGlass.Paint.accent
        #expect(ns(paint["accent"]?["at"]) == [accent.x, accent.y] && n(paint["accent"]?["r"]) == accent.r && n(paint["accent"]?["opacity"]) == accent.opacity)
        let light = AgentGlass.Paint.highlight
        #expect(ns(paint["highlight"]?["at"]) == [light.x, light.y] && n(paint["highlight"]?["r"]) == light.r)
        #expect((paint["highlight"]?["stops"]?.array ?? []).map(ns) == AgentGlass.Paint.highlightStops.map { [$0.at, $0.opacity] })
        let shade = AgentGlass.Paint.shade
        #expect(ns(paint["shade"]?["at"]) == [shade.x, shade.y] && n(paint["shade"]?["r"]) == shade.r)
        #expect(n(paint["shade"]?["opacity"]?["light"]) == AgentGlass.Paint.shadeOpacity(.light) && n(paint["shade"]?["opacity"]?["dark"]) == AgentGlass.Paint.shadeOpacity(.dark))

        typealias G = AgentGlass.Glow
        let pool = v.glow["pool"], shadow = v.glow["shadow"], blur = v.glow["blur"]
        #expect(n(pool?["minSize"]) == Double(G.poolFrom) && n(pool?["spread"]) == Double(G.poolSpread) && n(pool?["breathe"]) == G.poolBreathe)
        #expect(n(pool?["opacity"]?["dark"]) == G.poolOpacity && n(pool?["opacity"]?["light"]) == 0)
        #expect((pool?["stops"]?.array ?? []).map { [n($0.array?[0]) ?? -1, $0.array?[1].string == "b" ? 1 : 0, n($0.array?[2]) ?? -1] } == G.poolStops.map { [$0.at, $0.ofB ? 1 : 0, $0.opacity] })
        #expect(n(shadow?["minSize"]) == Double(G.shadowFrom) && n(shadow?["breathe"]) == G.shadowBreathe)
        #expect(n(shadow?["opacity"]?["light"]) == G.shadowOpacity && n(shadow?["opacity"]?["dark"]) == 0)
        let box = shadow?["box"]
        #expect([n(box?["left"]), n(box?["right"]), n(box?["top"]), n(box?["bottom"])] == [G.shadowBox.left, G.shadowBox.right, G.shadowBox.top, G.shadowBox.bottom])
        #expect((shadow?["stops"]?.array ?? []).map { [n($0.array?[0]) ?? -1, n($0.array?[2]) ?? -1] } == G.shadowStops.map { [$0.at, $0.opacity] })
        #expect((shadow?["stops"]?.array ?? []).allSatisfy { $0.array?[1].string == "b" })
        #expect(n(blur?["minSize"]) == Double(G.blurFrom) && n(blur?["radius"]) == G.blurRadius)
        #expect(n(blur?["opacity"]?["light"]) == G.blurOpacity(.light) && n(blur?["opacity"]?["dark"]) == G.blurOpacity(.dark))
        #expect(n(blur?["dy"]?["light"]) == G.blurDrop(.light) && n(blur?["dy"]?["dark"]) == G.blurDrop(.dark))
        #expect(n(v.glow["period"]) == G.period)

        let dot = v.dot
        for state in AgentGlass.State.allCases {
            #expect(dot["colors"]?[state.rawValue]?["light"]?.string == AgentGlass.Dot.colors[state]?.light && dot["colors"]?[state.rawValue]?["dark"]?.string == AgentGlass.Dot.colors[state]?.dark, "\(state)")
        }
        #expect(n(dot["idleRing"]) == Double(AgentGlass.Dot.idleRing))
        #expect((dot["sizes"]?.array ?? []).map { [n($0["upTo"]), n($0["size"]), n($0["out"]), n($0["cut"])] } == AgentGlass.Dot.sizes.map { [Double($0.upTo), Double($0.size), Double($0.out), Double($0.cut)] as [Double?] })
    }

    /// A glass that waits on you knocks, its motion saying it, not a colour (the lead's words of 28 November 2026): three
    /// knocks of 600 ms through its turns of 7°, one each 4 s of the clock, then rest (core's GLASS_NUDGE).
    @Test func itsFinishIsCoresForEveryRamp() throws {
        let f = Self.vectors.finish
        func n(_ value: JSONValue?) -> Double? { if case .number(let x)? = value { x } else { nil } }
        func point(_ value: JSONValue?) -> CGPoint? {
            guard let pair = value?.array, pair.count == 2, let x = n(pair[0]), let y = n(pair[1]) else { return nil }
            return CGPoint(x: x, y: y)
        }
        func forms(_ value: JSONValue?) -> AgentMark.Forms? {
            guard let light = value?.object?["light"]?.string, let dark = value?.object?["dark"]?.string else { return nil }
            return .init(light: light, dark: dark)
        }
        func opacity(_ value: JSONValue?, _ of: (AgentMark.Theme) -> Double) -> Bool { n(value?.object?["light"]) == of(.light) && n(value?.object?["dark"]) == of(.dark) }
        let F = AgentGlass.Finish.self
        let o = try #require(f.object)
        #expect(point(o["light"]) == CGPoint(x: F.light.x, y: F.light.y))
        #expect(n(o["minSize"]) == Double(F.minSize))
        #expect(n(o["edge"]?.object?["along"]) == F.edgeAlong && o["edge"]?.object?["color"]?.string == "highlight")
        #expect(opacity(o["edge"]?.object?["opacity"], F.edgeOpacity))
        #expect(n(o["depth"]?.object?["along"]) == F.depthAlong && o["depth"]?.object?["color"]?.string == "deep")
        #expect(opacity(o["depth"]?.object?["opacity"], F.depthOpacity))
        let stops = (o["sheen"]?.object?["stops"]?.array ?? []).compactMap(point)
        #expect(o["sheen"]?.object?["color"]?.string == "highlight")
        #expect(stops.map { Double($0.x) } == F.sheenStops.map(\.at) && stops.map { Double($0.y) } == F.sheenStops.map(\.weight))
        #expect(opacity(o["sheen"]?.object?["opacity"], F.sheenOpacity))
        let ramps = o["ramps"]?.array ?? []
        #expect(ramps.count == AgentGlass.ramps.count)
        for (ramp, want) in zip(AgentGlass.ramps, ramps) {
            let w = try #require(want.object)
            #expect(w["id"]?.string == ramp.id)
            let got = F.of(ramp)
            #expect(point(w["edge"]?.object?["offset"]) == got.edge, "\(ramp.id): edge")
            #expect(forms(w["edge"]?.object?["color"]) == got.edgeColor, "\(ramp.id): edge's colour")
            #expect(point(w["depth"]?.object?["offset"]) == got.depth, "\(ramp.id): depth")
            #expect(forms(w["depth"]?.object?["color"]) == got.depthColor, "\(ramp.id): depth's colour")
            #expect(point(w["sheen"]?.object?["from"]) == got.sheenFrom && point(w["sheen"]?.object?["to"]) == got.sheenTo, "\(ramp.id): sheen")
            #expect(forms(w["sheen"]?.object?["color"]) == got.sheenColor, "\(ramp.id): sheen's colour")
            #expect(opacity(w["edge"]?.object?["opacity"], F.edgeOpacity) && opacity(w["depth"]?.object?["opacity"], F.depthOpacity) && opacity(w["sheen"]?.object?["opacity"], F.sheenOpacity))
        }
    }

    @Test func itsFinishIsASheenAtEverySizeAndAnEdgeAndDepthFromTwentyPoints() throws {
        // The Pill in Sky's ramp: finished, its face's colours move (the sheen) at 16 pt and at 24; only from 20 pt does
        // anything show past the face (its edge and depth behind it), nothing at 16.
        let pill = AgentGlass.shapes.firstIndex { $0.id == "pill" }!
        for (size, lipped) in [(CGFloat(16), false), (24, true)] {
            for theme in [AgentMark.Theme.light, .dark] {
                let bare = try #require(GlassDrawing.draw(shape: AgentGlass.shapes[pill], ramp: AgentGlass.ramps[4], size: size, theme: theme, scale: 4, pad: 0.3, blur: nil))
                let done = try #require(GlassDrawing.draw(shape: AgentGlass.shapes[pill], ramp: AgentGlass.ramps[4], size: size, theme: theme, scale: 4, pad: 0.3, blur: nil, finished: true))
                let (a, b) = (pixels(bare), pixels(done))
                let seen = { (p: [UInt8]) in stride(from: 3, to: p.count, by: 4).filter { p[$0] > 0 }.count }
                let moved = stride(from: 0, to: a.count, by: 4).contains { i in a[i + 3] == 255 && (0..<3).contains { abs(Int(a[i + $0]) - Int(b[i + $0])) > 4 } }
                #expect(moved, "\(size) pt, \(theme): no sheen on the face")
                #expect(lipped ? seen(b) > seen(a) : seen(b) == seen(a), "\(size) pt, \(theme): \(seen(a)) pixels bare, \(seen(b)) finished")
            }
        }
    }

    @Test func itKnocksAsCoresGlassKnocks() {
        let v = Self.vectors.nudge
        #expect(v.every == AgentGlass.Nudge.every && v.ms == AgentGlass.Nudge.ms && v.turn == AgentGlass.Nudge.turn, "\(v)")
        #expect(v.turns == AgentGlass.Nudge.turns, "\(v.turns)")
        #expect(v.count == AgentGlass.Nudge.count, "knocks \(AgentGlass.Nudge.count) times against core's \(v.count)")
    }

    /// When it knocks (core's nudgeNow), as an app keeps it from one drawing to the next: when it starts to wait on you;
    /// not for the same again; again for more; not for less; again for more after less; not at work; again once it waits
    /// again; not at rest; and for three at once.
    @Test func itKnocksOnlyWhenSomethingNewWaitsOnIt() {
        var before: Int? = nil
        for (n, step) in Self.vectors.knocks.enumerated() {
            let now = AgentGlass.nudgeNow(before: before, state: AgentGlass.State(rawValue: step.state), needs: step.needs)
            #expect(now.knock == step.knock, "step \(n): \(step.state) \(step.needs)")
            before = now.after
        }
        #expect(Self.vectors.knocks.count == 9)
    }

    /// What an agent's glass knocks for is what the list that is home counts (lib/roster.ts homeRows' count, the vectors'
    /// agents.home): the approvals it asks for and the tasks proposed to it, else one while it needs you otherwise.
    @Test func itKnocksForWhatTheListCounts() throws {
        struct HomeRow: Decodable { let key: String; let count: Int }
        struct Agents: Decodable { let snapshot: TeamSnapshot; let asks: [Ask]; let home: [HomeRow] }
        struct Root: Decodable { let agents: Agents }
        let url = try #require(Bundle(for: Token.self).url(forResource: "core-vectors", withExtension: "json"))
        let agents = try JSONDecoder().decode(Root.self, from: Data(contentsOf: url)).agents
        let counts = Dictionary(uniqueKeysWithValues: agents.home.map { ($0.key, $0.count) })
        let rows = Roster.rows(snapshot: agents.snapshot, asks: agents.asks)
        #expect(!rows.isEmpty && rows.contains { counts["person:\($0.id)"] ?? 0 > 0 })
        for row in rows {
            #expect(Roster.waits(on: row, snapshot: agents.snapshot, asks: agents.asks) == counts["person:\(row.id)"], "\(row.id)")
        }
    }

    /// A knock armed for an agent is given once for the app's life, by whichever of its glasses comes first; a new need
    /// arms another.
    @MainActor @Test func aKnockIsGivenOnceForEachNewNeed() {
        let agent = "test-\(UUID().uuidString.prefix(8).lowercased())"
        #expect(GlassKnocked.take(GlassKnock(agent: agent, armed: 1)))
        #expect(!GlassKnocked.take(GlassKnock(agent: agent, armed: 1)), "drawn again, it knocked again for the same need")
        #expect(GlassKnocked.take(GlassKnock(agent: agent, armed: 2)), "a new need didn't knock")
    }

    @Test func itsRampsAreCores() {
        let v = Self.vectors
        #expect(AgentGlass.ramps.map(\.id) == v.ramps.map(\.id))
        for (mine, core) in zip(AgentGlass.ramps + [AgentGlass.pearl], v.ramps + [v.pearl]) {
            #expect(stops(mine.light) == core.light && stops(mine.dark) == core.dark, "\(core.id)")
        }
    }

    @Test func anAgentsGlassIsReadAsCoreReadsIt() {
        for read in Self.vectors.reads {
            let glass = AgentGlass.of(id: read.id, profile: read.profile)
            #expect(Vectors.Pair(color: glass.color, shape: glass.shape) == read.glass, "\(read.id) \(String(describing: read.profile))")
            #expect((AgentGlass.read(read.profile) != nil) == read.own, "\(String(describing: read.profile))")
        }
        for state in Self.vectors.states {
            #expect(AgentGlass.state(MarkState(rawValue: state.state)!).rawValue == state.glass, "\(state.state)")
        }
    }

    @Test func aNodesRuleIsCoresSoTheEditorShowsWhatItWillGive() {
        var given: [AgentGlass] = []
        for case_ in Self.vectors.given {
            #expect(AgentMark.seed(case_.id) == case_.seed)
            let glass = AgentGlass.assign(case_.id, after: given)
            #expect(Vectors.Pair(color: glass.color, shape: glass.shape) == case_.glass, "\(case_.id)")
            given.append(glass)
        }
        for case_ in Self.vectors.chosen {
            let others = case_.others.map { AgentGlass(color: $0.color, shape: $0.shape) }
            // (A colour chosen as an app chooses it: its hex, snapped; or one of the eight already, by its index.)
            let chosen: String? = switch case_.chosen {
            case .string(let hex): hex
            case .number(let n): AgentMark.palette[Int(n)].forms.light
            default: nil
            }
            let glass = AgentGlass.assign(case_.id, after: others, chosen: chosen)
            #expect(Vectors.Pair(color: glass.color, shape: glass.shape) == case_.glass, "\(case_.id)")
        }
    }

    // MARK: Its pictures

    /// A picture's pixel at a point of the avatar's box (0 to 100), un-premultiplied.
    private func pixel(_ image: CGImage, pad: CGFloat, x: Double, y: Double) -> (r: Int, g: Int, b: Int, a: Int) {
        let space = CGColorSpace(name: CGColorSpace.sRGB)!
        var bytes = [UInt8](repeating: 0, count: image.width * image.height * 4)
        bytes.withUnsafeMutableBytes { buffer in
            let ctx = CGContext(data: buffer.baseAddress, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: image.width * 4, space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
            ctx.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
        }
        let span = 100 * (1 + 2 * pad)
        let px = Int((Double(pad) * 100 + x) / span * Double(image.width)), py = Int((Double(pad) * 100 + y) / span * Double(image.height))
        let i = (py * image.width + px) * 4
        let a = Int(bytes[i + 3])
        let plain = { (c: UInt8) in a == 0 ? 0 : min(255, Int(c) * 255 / a) }
        return (plain(bytes[i]), plain(bytes[i + 1]), plain(bytes[i + 2]), a)
    }

    @Test func itsPaintIsInsideItsShapeAndNothingIsOutside() throws {
        // The Pill (index 12) in Sky's ramp at 24 pt: its middle solid, in its paint; its corners clear (no blur at 24).
        let pill = AgentGlass.shapes.firstIndex { $0.id == "pill" }!
        let image = try #require(GlassDrawing.draw(shape: AgentGlass.shapes[pill], ramp: AgentGlass.ramps[4], size: 24, theme: .light, scale: 4, pad: 0.3, blur: nil))
        let middle = pixel(image, pad: 0.3, x: 50, y: 50)
        #expect(middle.a > 250)
        #expect(middle.b > middle.r, "Sky's paint is blue: \(middle)")
        #expect(pixel(image, pad: 0.3, x: 8, y: 8).a == 0 && pixel(image, pad: 0.3, x: 92, y: 92).a == 0)
        // The Ring's middle is its hole.
        let ring = AgentGlass.shapes.firstIndex { $0.id == "ring" }!
        let hoop = try #require(GlassDrawing.draw(shape: AgentGlass.shapes[ring], ramp: AgentGlass.ramps[0], size: 24, theme: .dark, scale: 4, pad: 0.3, blur: nil))
        #expect(pixel(hoop, pad: 0.3, x: 50, y: 50).a == 0 && pixel(hoop, pad: 0.3, x: 50, y: 22).a > 250)
    }

    /// A picture's pixels, straight (not premultiplied), RGBA row by row.
    private func pixels(_ image: CGImage) -> [UInt8] {
        let space = CGColorSpace(name: CGColorSpace.sRGB)!
        var bytes = [UInt8](repeating: 0, count: image.width * image.height * 4)
        bytes.withUnsafeMutableBytes { buffer in
            let ctx = CGContext(data: buffer.baseAddress, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: image.width * 4, space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
            ctx.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
        }
        return bytes
    }

    @Test func itsSoftEdgeLeavesNoSeamInItsPaint() throws {
        // A fill's soft edge is a round stroke along its path, half of it inside the fill: wherever the bare path is
        // solid, the soft shape is painted exactly as the bare one is, with no line where the stroke's inside meets the
        // fill (27 November 2026: the pearl I-beam at 96 pt showed one, 3 to 4 levels bright, its paint drawn twice).
        for (soft, ramp) in [(AgentGlass.ibeam, AgentGlass.pearl), (AgentGlass.shapes[20], AgentGlass.ramps[5])] {
            let bare = AgentGlass.Shape(id: soft.id, name: soft.name, family: soft.family, tube: false, width: 0, smallWidth: 0, d: soft.d)
            for theme in [AgentMark.Theme.light, .dark] {
                let a = try #require(GlassDrawing.draw(shape: soft, ramp: ramp, size: 96, theme: theme, scale: 3, pad: 0, blur: nil))
                let b = try #require(GlassDrawing.draw(shape: bare, ramp: ramp, size: 96, theme: theme, scale: 3, pad: 0, blur: nil))
                let (pa, pb, w, h) = (pixels(a), pixels(b), a.width, a.height)
                var worst = 0, at = (0, 0), solid = 0
                for y in 1..<(h - 1) {
                    for x in 1..<(w - 1) where (-1...1).allSatisfy({ dy in (-1...1).allSatisfy({ dx in pb[((y + dy) * w + x + dx) * 4 + 3] == 255 }) }) {
                        solid += 1
                        let i = (y * w + x) * 4
                        let apart = (0..<3).map { abs(Int(pa[i + $0]) - Int(pb[i + $0])) }.max()!
                        if apart > worst { (worst, at) = (apart, (x, y)) }
                    }
                }
                #expect(solid > 1000, "\(soft.id): the bare shape is solid somewhere")
                #expect(worst <= 1, "\(soft.id), \(theme): painted \(worst) levels apart from the bare shape at \(at)")
            }
        }
    }

    @Test @MainActor func fromFortyPointsItsBlurGlowsRoundItAndNotBefore() throws {
        let pill = AgentGlass.shapes.firstIndex { $0.id == "pill" }!
        let at40 = try #require(GlassPictures.picture(shape: pill, ramp: 4, size: 40, theme: .dark, scale: 2))
        let at24 = try #require(GlassPictures.picture(shape: pill, ramp: 4, size: 24, theme: .dark, scale: 2))
        // Five units out from the pill's long side (x + y = 124.8, its lower right): a faint glow at 40, nothing at 24.
        let span = (at40.span - 1) / 2
        #expect(pixel(at40.image, pad: span, x: 66, y: 66).a > 0)
        #expect(pixel(at24.image, pad: span, x: 66, y: 66).a == 0)
        // And it is made once: asked again, the same picture.
        #expect(GlassPictures.picture(shape: pill, ramp: 4, size: 40, theme: .dark, scale: 2)!.image === at40.image)
    }

    /// A view, drawn as the screen would at twice its points: its pixels, straight, and how wide it is.
    @MainActor private func drawn(_ view: some View, width: CGFloat, height: CGFloat) throws -> (bytes: [UInt8], width: Int) {
        let renderer = ImageRenderer(content: view.frame(width: width, height: height))
        renderer.scale = 2
        let image = try #require(renderer.cgImage)
        return (pixels(image), image.width)
    }

    @Test @MainActor func aStatesDotIsCutOutOfWhatItSitsOn() throws {
        // The dot (GlassCut, the app's and a Live Activity's) on a red 40 pt box, set 10 pt in: working's blue at its
        // middle, the ring round it taken out of the red, the red elsewhere as it was.
        let red = Color(.sRGB, red: 1, green: 0, blue: 0)
        let (bytes, width) = try drawn(GlassCut(size: 40, state: .working, theme: .light) { red.frame(width: 40, height: 40) }.padding(10), width: 60, height: 60)
        func at(_ x: Double, _ y: Double) -> [Int] { let i = (Int(y * 2) * width + Int(x * 2)) * 4; return (0..<4).map { Int(bytes[i + $0]) } }
        // At 40 pt: a dot of 10, 1 past the corner, cut 2 wide: its middle at 36 of the box, its ring out to 7 from it.
        let middle = 10 + 40 + 1 - 5.0
        #expect(at(middle, middle) == [0x15, 0x5d, 0xfc, 255], "\(at(middle, middle))")
        #expect(at(middle - 4.4, middle - 4.4)[3] == 0, "the cut: \(at(middle - 4.4, middle - 4.4))")
        #expect(at(20, 20) == [255, 0, 0, 255] && at(45, 20) == [255, 0, 0, 255])
    }

    @Test @MainActor func yourAgentsPearlGlowsOnADarkPageAndIsInkedOnNothingOnALightOne() throws {
        // Lit as an agent's glass is, in core's pearl: on a dark page the pearl, its pool past its box (where its blur
        // doesn't reach); on a light page the pearl inked (core's light stops), on nothing (the owner's word of 27 November
        // 2026: no tile anywhere), with no shadow under it.
        let key = "invincible.guardian-mark"
        UserDefaults.standard.set("pearl", forKey: key)
        defer { UserDefaults.standard.removeObject(forKey: key) }
        for theme in [ColorScheme.dark, .light] {
            let (bytes, width) = try drawn(GuardianMark(size: 60).padding(30).environment(\.colorScheme, theme).environment(\.displayScale, 2), width: 120, height: 120)
            func at(_ x: Double, _ y: Double) -> [Int] { let i = (Int(y * 2) * width + Int(x * 2)) * 4; return (0..<4).map { Int(bytes[i + $0]) } }
            // 8 % of its size left of its box, at its middle; under its box, where an agent's shadow lies; inside its box at
            // its left edge, beside the I-beam, where a tile was; and the I-beam's web, its body.
            let beside = at(30 - 4.8, 60)[3], under = at(60, 30 + 60 * 1.08)[3], edge = at(30 + 4, 60)[3], body = at(60, 60)
            #expect(body[3] == 255, "its body: \(body)")
            if theme == .dark {
                #expect(beside > 4, "its pool, beside it: \(beside)")
                #expect(body[0..<3].allSatisfy { $0 > 128 }, "the pearl, light on a dark page: \(body)")
            } else {
                // (Under it, at most its own blur's last trace, moved down on a light page: 1 of 255. An agent's shadow is
                // about 21 there.)
                #expect(beside == 0 && under <= 2, "nothing past it on a light page: \(beside), \(under)")
                // (A tile there was solid: 255.)
                #expect(edge < 16, "no tile behind it: \(edge)")
                #expect(body[0..<3].allSatisfy { $0 < 128 }, "the pearl inked, dark on a light page: \(body)")
            }
        }
    }

    @Test @MainActor func anAgentsFaceIsItsGlass() throws {
        // AgentFace draws the glass its avatar names: the Pill in Sky's ramp, its middle solid and blue.
        let pill = AgentGlass.shapes.firstIndex { $0.id == "pill" }!
        let profile = JSONValue.object(["v": .number(4), "color": .string(AgentMark.palette[4].forms.light), "shape": .number(Double(pill))])
        #expect(AgentGlass.of(id: "builder", profile: profile) == AgentGlass(color: 4, shape: pill))
        let renderer = ImageRenderer(content: AgentFace(id: "builder", profile: profile, size: 100).environment(\.colorScheme, .light).frame(width: 100, height: 100))
        renderer.scale = 2
        let image = try #require(renderer.cgImage)
        let middle = pixel(image, pad: 0, x: 50, y: 50)
        #expect(middle.a > 250 && middle.b > middle.r, "\(middle)")
    }
}
