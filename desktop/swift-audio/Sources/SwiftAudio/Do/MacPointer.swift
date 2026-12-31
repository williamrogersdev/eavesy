import AppKit
import SwiftUI

/// How Eavesy can tell you did what it pointed at. "Done" on the note always works.
enum MacUntil: String, CaseIterable {
    case press, filled, copied, done

    var hint: String {
        switch self {
        case .press: return "Eavesy goes on once you click it."
        case .filled: return "Eavesy goes on once it's filled in."
        case .copied: return "Eavesy goes on once you've copied it."
        case .done: return "Click Done when you've finished."
        }
    }
}

/// One thing for you to do yourself, in the agent's words.
struct MacGuide: Equatable {
    static let limit = 140
    let note: String
    let until: MacUntil

    init(note: String?, until: String?) throws {
        let shown = MacPolicy.plain(note ?? "", limit: Self.limit)
        guard !shown.isEmpty, (note ?? "").count <= Self.limit else { throw DoError("Say what to do there, in up to \(Self.limit) characters.") }
        guard let until = MacUntil(rawValue: until ?? "done") else { throw DoError("until is " + MacUntil.allCases.map(\.rawValue).joined(separator: ", ") + ".") }
        self.note = shown
        self.until = until
    }
}

/// What you answered on the note.
enum MacGuided { case done, skip, stop }

/// What an agent points at: something in the window, or a spot counted from the
/// window's top left.
enum MacTarget {
    case node(AXUIElement), spot(CGPoint)
}

/// Where the note goes beside its target, and the arrow between them. In screen
/// points from the bottom left.
struct MacPointing: Equatable {
    static let gap: CGFloat = 64
    static let margin: CGFloat = 12

    let note: CGRect
    let from: CGPoint
    let to: CGPoint

    /// Beside the target where there's room, never over it: right, left, below,
    /// then above. A target that fills the screen gets the note in a corner.
    static func place(_ size: CGSize, beside target: CGRect, in area: CGRect) -> MacPointing {
        let room = area.insetBy(dx: margin, dy: margin)
        func within(_ value: CGFloat, _ low: CGFloat, _ high: CGFloat) -> CGFloat { min(max(value, low), max(low, high)) }
        let x = within(target.midX - size.width / 2, room.minX, room.maxX - size.width)
        let y = within(target.midY - size.height / 2, room.minY, room.maxY - size.height)
        if target.maxX + gap + size.width <= room.maxX {
            let note = CGRect(origin: CGPoint(x: target.maxX + gap, y: y), size: size)
            return MacPointing(note: note, from: CGPoint(x: note.minX, y: note.midY), to: CGPoint(x: target.maxX, y: target.midY))
        }
        if target.minX - gap - size.width >= room.minX {
            let note = CGRect(origin: CGPoint(x: target.minX - gap - size.width, y: y), size: size)
            return MacPointing(note: note, from: CGPoint(x: note.maxX, y: note.midY), to: CGPoint(x: target.minX, y: target.midY))
        }
        if target.minY - gap - size.height >= room.minY {
            let note = CGRect(origin: CGPoint(x: x, y: target.minY - gap - size.height), size: size)
            return MacPointing(note: note, from: CGPoint(x: note.midX, y: note.maxY), to: CGPoint(x: target.midX, y: target.minY))
        }
        if target.maxY + gap + size.height <= room.maxY {
            let note = CGRect(origin: CGPoint(x: x, y: target.maxY + gap), size: size)
            return MacPointing(note: note, from: CGPoint(x: note.midX, y: note.minY), to: CGPoint(x: target.midX, y: target.maxY))
        }
        let note = CGRect(origin: CGPoint(x: room.maxX - size.width, y: room.minY), size: size)
        return MacPointing(note: note, from: CGPoint(x: note.minX, y: note.midY), to: CGPoint(x: target.midX, y: target.midY))
    }

    /// The point the arrow bends towards.
    var bend: CGPoint {
        CGPoint(x: (from.x + to.x) / 2 - (to.y - from.y) * 0.2, y: (from.y + to.y) / 2 + (to.x - from.x) * 0.2)
    }

    func moved(by offset: CGPoint) -> MacPointing {
        func move(_ point: CGPoint) -> CGPoint { CGPoint(x: point.x - offset.x, y: point.y - offset.y) }
        return MacPointing(note: CGRect(origin: move(note.origin), size: note.size), from: move(from), to: move(to))
    }
}

/// Draws the ring and the arrow over the whole screen. Clicks go through it.
private final class ArrowView: NSView {
    private static let manila = NSColor(srgbRed: 226 / 255, green: 184 / 255, blue: 102 / 255, alpha: 1)
    var drawing: (ring: CGRect, arrow: MacPointing)? { didSet { needsDisplay = true } }

    override func draw(_ dirtyRect: NSRect) {
        guard let (ring, arrow) = drawing else { return }
        let path = NSBezierPath(roundedRect: ring, xRadius: 9, yRadius: 9)
        let bend = arrow.bend
        path.move(to: arrow.from)
        // The same curve as a quadratic one bent towards that point.
        path.curve(to: arrow.to,
                   controlPoint1: CGPoint(x: arrow.from.x + (bend.x - arrow.from.x) * 2 / 3, y: arrow.from.y + (bend.y - arrow.from.y) * 2 / 3),
                   controlPoint2: CGPoint(x: arrow.to.x + (bend.x - arrow.to.x) * 2 / 3, y: arrow.to.y + (bend.y - arrow.to.y) * 2 / 3))
        let back = atan2(bend.y - arrow.to.y, bend.x - arrow.to.x)
        for side in [-0.5, 0.5] as [CGFloat] {
            path.move(to: arrow.to)
            path.line(to: CGPoint(x: arrow.to.x + cos(back + side) * 18, y: arrow.to.y + sin(back + side) * 18))
        }
        path.lineCapStyle = .round
        path.lineJoinStyle = .round
        // Dark under light, so it shows on any page.
        for (width, color) in [(8, NSColor.black.withAlphaComponent(0.55)), (4, Self.manila)] as [(CGFloat, NSColor)] {
            path.lineWidth = width
            color.setStroke()
            path.stroke()
        }
    }
}

private struct GuideNote: View {
    let guide: MacGuide
    let agent: String
    let answer: (MacGuided) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Text("Your turn").font(.system(size: 13, weight: .semibold))
                // The words are the agent's, so it says whose they are.
                Text(verbatim: "from " + agent).font(.system(size: 13)).foregroundStyle(Bar.quiet).lineLimit(1)
            }
            Text(verbatim: guide.note).font(.system(size: 16, weight: .medium)).fixedSize(horizontal: false, vertical: true)
            Text(guide.until.hint).font(.system(size: 13)).foregroundStyle(Bar.quiet).fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 8) {
                Button("Done") { answer(.done) }
                Button("Skip") { answer(.skip) }
                Spacer(minLength: 0)
                Button("Stop") { answer(.stop) }.help("Ends the whole task")
            }.buttonStyle(StopButton())
        }
        .padding(16).frame(width: 300, alignment: .leading)
        .foregroundStyle(Bar.ink)
        .background(Bar.fill, in: RoundedRectangle(cornerRadius: Bar.corner))
        .overlay { RoundedRectangle(cornerRadius: Bar.corner).strokeBorder(Bar.line) }
    }
}

/// The arrow on your screen and the note at its tail.
@MainActor final class MacPointer {
    /// You clicked what it points at.
    private(set) var pressed = false
    private lazy var canvas = Self.floating(NSPanel(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: true))
    private lazy var note = Self.floating(CardPanel(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: true))
    private let arrow = ArrowView()
    private var guide: MacGuide?
    private var target: CGRect?
    private var monitor: Any?

    private static func floating(_ panel: NSPanel) -> NSPanel {
        panel.level = .statusBar
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false
        panel.becomesKeyOnlyIfNeeded = true
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
        return panel
    }

    func start() {
        stop()
        pressed = false
        monitor = NSEvent.addGlobalMonitorForEvents(matching: .leftMouseUp) { [weak self] _ in
            guard let self, let target = self.target, target.insetBy(dx: -3, dy: -3).contains(NSEvent.mouseLocation) else { return }
            self.pressed = true
        }
    }

    func stop() {
        if let monitor { NSEvent.removeMonitor(monitor) }
        monitor = nil
        hide()
        guide = nil
    }

    func hide() {
        guard target != nil else { return }
        target = nil
        canvas.orderOut(nil)
        note.orderOut(nil)
    }

    /// `frame` is in screen points from the top left, as accessibility has it.
    /// False when it isn't on any screen.
    func show(_ guide: MacGuide, from agent: String, at frame: CGRect, answer: @escaping (MacGuided) -> Void) -> Bool {
        let place = PermissionGuide.cocoaRect(fromCG: frame, mainScreenHeight: NSScreen.screens.first?.frame.maxY ?? 0)
        guard let screen = NSScreen.screens.first(where: { $0.frame.contains(CGPoint(x: place.midX, y: place.midY)) }) else { return false }
        guard place != target || guide != self.guide else { return true }
        if guide != self.guide {
            self.guide = guide
            let host = NSHostingController(rootView: GuideNote(guide: guide, agent: agent, answer: answer))
            note.contentViewController = host
            note.setContentSize(host.view.fittingSize)
            NSAccessibility.post(element: note, notification: .announcementRequested,
                                 userInfo: [.announcement: "Your turn. " + guide.note, .priority: NSAccessibilityPriorityLevel.high.rawValue])
        }
        let hidden = target == nil
        target = place
        // No bigger than the screen, however far a long field goes past it.
        let ring = place.insetBy(dx: -5, dy: -5).intersection(screen.frame.insetBy(dx: 3, dy: 3))
        let pointing = MacPointing.place(note.frame.size, beside: ring, in: screen.visibleFrame)
        note.setFrameOrigin(pointing.note.origin)
        if canvas.contentView !== arrow { canvas.contentView = arrow }
        canvas.ignoresMouseEvents = true
        canvas.hasShadow = false
        canvas.setFrame(screen.frame, display: false)
        arrow.drawing = (ring.offsetBy(dx: -screen.frame.minX, dy: -screen.frame.minY), pointing.moved(by: screen.frame.origin))
        if hidden {
            canvas.orderFrontRegardless()
            note.orderFrontRegardless()
            pulse()
        }
        return true
    }

    private func pulse() {
        arrow.wantsLayer = true
        arrow.layer?.removeAllAnimations()
        guard !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion else { return }
        let fade = CABasicAnimation(keyPath: "opacity")
        fade.fromValue = 1
        fade.toValue = 0.6
        fade.duration = 0.8
        fade.autoreverses = true
        fade.repeatCount = 4
        arrow.layer?.add(fade, forKey: "pulse")
    }
}
