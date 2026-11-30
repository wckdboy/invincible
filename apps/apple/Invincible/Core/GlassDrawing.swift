import CoreGraphics
import CoreImage
import Foundation

/// One glass, drawn with Core Graphics (and its blur with Core Image) from Core/Glass.swift's numbers, as the web's SVG
/// draws it: its paint over its fill and its soft stroke (or its tube's round line), as one; `finished`, with its finish
/// (AgentGlass.Finish): a sheen across the face at every size, and from 20 pt a lit edge and a depth behind it, along the
/// one light. Its blur, from 40 pt, is of the face alone.
enum GlassDrawing {
    static func draw(shape: AgentGlass.Shape, ramp: AgentGlass.Ramp, size: CGFloat, theme: AgentMark.Theme, scale: CGFloat, pad: CGFloat, blur: CIContext?, finished: Bool = false) -> CGImage? {
        let pixels = Int((size * (1 + 2 * pad) * scale).rounded(.up))
        guard pixels > 0, let space = CGColorSpace(name: CGColorSpace.sRGB) else { return nil }
        let k = size * scale / 100
        let origin = CGPoint(x: size * pad * scale, y: size * pad * scale)
        func layer(_ draw: (CGContext) -> Void) -> CGImage? {
            guard let ctx = CGContext(data: nil, width: pixels, height: pixels, bitsPerComponent: 8, bytesPerRow: 0, space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
            // (Its box from the top left, as the path's numbers are.)
            ctx.translateBy(x: 0, y: CGFloat(pixels))
            ctx.scaleBy(x: 1, y: -1)
            draw(ctx)
            return ctx.makeImage()
        }
        let width = (size <= 16 ? shape.smallWidth : shape.width) * k
        let path = AgentGlass.path(shape.d, scale: k, offset: origin)
        let regions: [CGPath] = shape.tube
            ? [path.copy(strokingWithWidth: width, lineCap: .round, lineJoin: .round, miterLimit: 10)]
            : width > 0 ? [path, path.copy(strokingWithWidth: width, lineCap: .round, lineJoin: .round, miterLimit: 10)] : [path]
        let stops = ramp.on(theme)
        // Its region, opaque, then its paint's layers atop it: the paint drawn once, through the one region, so no seam
        // shows where a fill's soft stroke meets the fill (each region painted in its own clip blended the see-through
        // layers twice along the stroke's inside edge).
        func paint(_ ctx: CGContext) {
            ctx.setFillColor(CGColor(gray: 0, alpha: 1))
            for region in regions {
                ctx.addPath(region)
                ctx.fillPath(using: .winding)
            }
            ctx.setBlendMode(.sourceAtop)
            fill(ctx, stops: stops, theme: theme, k: k, origin: origin, space: space)
            // Its finish's sheen, the paint's fifth layer at every size: a band across it, square to the light.
            if finished { sheen(ctx, ramp: ramp, theme: theme, k: k, origin: origin, space: space) }
            ctx.setBlendMode(.normal)
        }
        guard let shapeImage = layer(paint) else { return nil }
        // (From 20 pt its edge and depth reach past the face along the light: wide enough to be seen.)
        let lipped = finished && size >= AgentGlass.Finish.minSize
        let ci = blur.flatMap { _ in CIFilter(name: "CIGaussianBlur") }
        guard ci != nil || lipped else { return shapeImage }
        let rect = CGRect(x: 0, y: 0, width: pixels, height: pixels)
        // (Pictures drawn as they are, in Core Graphics' own space: down the page is down its y.)
        guard let ctx = CGContext(data: nil, width: pixels, height: pixels, bitsPerComponent: 8, bytesPerRow: 0, space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return shapeImage }
        if let blur, let ci {
            // A blurred copy of the face (of it alone: its edge and depth are the glass's, not its glow's), under it: at
            // the page's opacity, moved down on a light page.
            ci.setValue(CIImage(cgImage: shapeImage), forKey: kCIInputImageKey)
            ci.setValue(AgentGlass.Glow.blurRadius * k, forKey: kCIInputRadiusKey)
            if let blurred = ci.outputImage?.cropped(to: rect), let soft = blur.createCGImage(blurred, from: rect) {
                ctx.setAlpha(AgentGlass.Glow.blurOpacity(theme))
                ctx.draw(soft, in: rect.offsetBy(dx: 0, dy: -AgentGlass.Glow.blurDrop(theme) * k))
                ctx.setAlpha(1)
            }
        }
        if lipped {
            // Its edge, then its depth: each the shape again, moved along the light, in its ramp's colour, behind the face.
            let finish = AgentGlass.Finish.of(ramp)
            let behind = [(finish.edge, finish.edgeColor, AgentGlass.Finish.edgeOpacity(theme)), (finish.depth, finish.depthColor, AgentGlass.Finish.depthOpacity(theme))]
            ctx.saveGState()
            // (Its box from the top left, as the path's numbers are.)
            ctx.translateBy(x: 0, y: CGFloat(pixels))
            ctx.scaleBy(x: 1, y: -1)
            for (offset, colour, opacity) in behind {
                ctx.saveGState()
                ctx.translateBy(x: offset.x * k, y: offset.y * k)
                // (Its region solid in a layer of its own, then that layer at its opacity: a fill and its soft stroke
                // don't stack their opacity where they meet.)
                ctx.setAlpha(opacity)
                ctx.beginTransparencyLayer(auxiliaryInfo: nil)
                ctx.setFillColor(CGColor(colorSpace: space, components: rgb(colour.on(theme)) + [1]) ?? CGColor(gray: 0, alpha: 0))
                for region in regions {
                    ctx.addPath(region)
                    ctx.fillPath(using: .winding)
                }
                ctx.endTransparencyLayer()
                ctx.restoreGState()
            }
            ctx.restoreGState()
        }
        ctx.draw(shapeImage, in: rect)
        return ctx.makeImage() ?? shapeImage
    }

    /// The sheen (AgentGlass.Finish): a linear blend over the box, from the light's side to the far one, each stop in the
    /// ramp's highlight at its weight times the page's opacity.
    private static func sheen(_ ctx: CGContext, ramp: AgentGlass.Ramp, theme: AgentMark.Theme, k: CGFloat, origin: CGPoint, space: CGColorSpace) {
        let finish = AgentGlass.Finish.of(ramp)
        let hex = finish.sheenColor.on(theme)
        let opacity = AgentGlass.Finish.sheenOpacity(theme)
        let colors = AgentGlass.Finish.sheenStops.map { CGColor(colorSpace: space, components: rgb(hex) + [$0.weight * opacity]) ?? CGColor(gray: 0, alpha: 0) }
        guard let band = CGGradient(colorsSpace: space, colors: colors as CFArray, locations: AgentGlass.Finish.sheenStops.map { CGFloat($0.at) }) else { return }
        func at(_ p: CGPoint) -> CGPoint { CGPoint(x: origin.x + p.x * k, y: origin.y + p.y * k) }
        ctx.drawLinearGradient(band, start: at(finish.sheenFrom), end: at(finish.sheenTo), options: [])
    }

    /// The paint's four layers over the box (AgentGlass.Paint), in the blend mode set: atop the region already drawn.
    private static func fill(_ ctx: CGContext, stops: AgentGlass.Stops, theme: AgentMark.Theme, k: CGFloat, origin: CGPoint, space: CGColorSpace) {
        func colour(_ hex: String, _ alpha: Double = 1) -> CGColor { CGColor(colorSpace: space, components: rgb(hex) + [alpha]) ?? CGColor(gray: 0, alpha: 0) }
        func gradient(_ list: [(CGColor, CGFloat)]) -> CGGradient? { CGGradient(colorsSpace: space, colors: list.map(\.0) as CFArray, locations: list.map(\.1)) }
        func at(_ x: Double, _ y: Double) -> CGPoint { CGPoint(x: origin.x + x * k, y: origin.y + y * k) }
        if let blend = gradient([(colour(stops.a), 0), (colour(stops.b), 1)]) {
            ctx.drawLinearGradient(blend, start: at(0, 0), end: at(100, 100), options: [.drawsBeforeStartLocation, .drawsAfterEndLocation])
        }
        let accent = AgentGlass.Paint.accent
        if let pool = gradient([(colour(stops.accent, accent.opacity), 0), (colour(stops.accent, 0), 1)]) {
            ctx.drawRadialGradient(pool, startCenter: at(accent.x, accent.y), startRadius: 0, endCenter: at(accent.x, accent.y), endRadius: accent.r * k, options: [])
        }
        let light = AgentGlass.Paint.highlight
        if let pool = gradient(AgentGlass.Paint.highlightStops.map { (colour(stops.highlight, $0.opacity), CGFloat($0.at)) }) {
            ctx.drawRadialGradient(pool, startCenter: at(light.x, light.y), startRadius: 0, endCenter: at(light.x, light.y), endRadius: light.r * k, options: [])
        }
        let shade = AgentGlass.Paint.shade
        if let deep = gradient([(colour(stops.deep, AgentGlass.Paint.shadeOpacity(theme)), 0), (colour(stops.deep, 0), 1)]) {
            ctx.drawRadialGradient(deep, startCenter: at(shade.x, shade.y), startRadius: 0, endCenter: at(shade.x, shade.y), endRadius: shade.r * k, options: [])
        }
    }

    private static func rgb(_ hex: String) -> [CGFloat] {
        let digits = hex.hasPrefix("#") ? String(hex.dropFirst()) : hex
        guard digits.count == 6, let n = UInt32(digits, radix: 16) else { return [0, 0, 0] }
        return [CGFloat((n >> 16) & 0xff) / 255, CGFloat((n >> 8) & 0xff) / 255, CGFloat(n & 0xff) / 255]
    }
}
