// Generate all Retina sizes directly from the same vector geometry as the favicon.
import AppKit
let target = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)

func draw(size: Int) -> Data {
    let image = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: size, pixelsHigh: size, bitsPerSample: 8,
        samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
    let context = NSGraphicsContext(bitmapImageRep: image)!
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = context
    let ctx = context.cgContext
    let scale = CGFloat(size) / 1024
    ctx.translateBy(x: 0, y: CGFloat(size))
    ctx.scaleBy(x: scale, y: -scale)
    let background = CGMutablePath()
    background.move(to: CGPoint(x: 401, y: 100))
    for angle in 0...3 {
        let rot = CGAffineTransform(translationX: 512, y: 512).rotated(by: CGFloat(angle) * .pi / 2).translatedBy(x: -512, y: -512)
        background.addLine(to: CGPoint(x: 623, y: 100), transform: rot)
        background.addCurve(to: CGPoint(x: 862, y: 162), control1: CGPoint(x: 752, y: 100), control2: CGPoint(x: 809, y: 109), transform: rot)
        background.addCurve(to: CGPoint(x: 924, y: 401), control1: CGPoint(x: 915, y: 215), control2: CGPoint(x: 924, y: 272), transform: rot)
    }
    background.closeSubpath()
    ctx.saveGState()
    ctx.setShadow(offset: CGSize(width: 0, height: -12 * scale), blur: 24 * scale, color: NSColor.black.withAlphaComponent(0.25).cgColor)
    ctx.addPath(background)
    ctx.setFillColor(NSColor.systemBlue.cgColor)
    ctx.fillPath()
    ctx.restoreGState()
    ctx.addPath(background)
    ctx.clip()
    let rgb = CGColorSpace(name: CGColorSpace.sRGB)!
    let blue = CGGradient(colorsSpace: rgb, colors: [
        CGColor(srgbRed: 0.36, green: 0.66, blue: 1, alpha: 1),
        CGColor(srgbRed: 0.21, green: 0.37, blue: 1, alpha: 1),
        CGColor(srgbRed: 0.14, green: 0.16, blue: 0.83, alpha: 1)
    ] as CFArray, locations: [0, 0.56, 1])!
    ctx.drawLinearGradient(blue, start: CGPoint(x: 343,y: 84), end: CGPoint(x: 742,y: 924), options: [.drawsBeforeStartLocation, .drawsAfterEndLocation])
    ctx.setStrokeColor(NSColor.white.withAlphaComponent(0.26).cgColor)
    ctx.setLineWidth(11)
    ctx.addPath(background)
    ctx.strokePath()
    ctx.translateBy(x: 512, y: 512)
    for _ in 0...1 {
        ctx.saveGState()
        ctx.scaleBy(x: 23.4, y: 23.4)
        ctx.translateBy(x: -20, y: -20)
        ctx.move(to: CGPoint(x: 10, y: 16.5))
        ctx.addLine(to: CGPoint(x: 21, y: 10))
        ctx.addCurve(to: CGPoint(x: 30.6, y: 12.5), control1: CGPoint(x: 24.35, y: 8.03), control2: CGPoint(x: 28.65, y: 9.15))
        ctx.addLine(to: CGPoint(x: 12.2, y: 23.3))
        ctx.addCurve(to: CGPoint(x: 10, y: 16.5), control1: CGPoint(x: 9.72, y: 22.33), control2: CGPoint(x: 8.68, y: 18.78))
        ctx.closePath()
        ctx.setShadow(offset: CGSize(width: 0, height: -9 * scale), blur: 20 * scale, color: NSColor(srgbRed: 0, green: 0.09, blue: 0.68, alpha: 0.35).cgColor)
        ctx.setFillColor(NSColor.white.cgColor)
        ctx.fillPath()
        ctx.restoreGState()
        ctx.rotate(by: .pi)
    }
    NSGraphicsContext.restoreGraphicsState()
    return image.representation(using: .png, properties: [:])!
}
for pointSize in [16, 32, 128, 256, 512] {
    for factor in [1, 2] {
        let name = "icon_\(pointSize)x\(pointSize)" + (factor == 2 ? "@2x" : "") + ".png"
        try draw(size: pointSize * factor).write(to: target.appendingPathComponent(name))
    }
}
