import AppKit


private func attr(_ node: AXUIElement, _ key: String) -> CFTypeRef? {
    var result: CFTypeRef?
    guard AXUIElementCopyAttributeValue(node, key as CFString, &result) == .success else { return nil }
    return result
}

private func window(_ root: AXUIElement) throws -> AXUIElement {
    guard let value = attr(root, "AXFocusedWindow"), CFGetTypeID(value) == AXUIElementGetTypeID() else {
        throw DoError("No focused window. Open a window and retry.")
    }
    return value as! AXUIElement
}

private struct ButtonTarget {
    let node: AXUIElement
    let name: String
    let frame: CGRect

    init?(_ node: AXUIElement) {
        guard let name = ["AXTitle", "AXDescription"].compactMap({ attr(node, $0) as? String }).first(where: { !$0.isEmpty }),
              name.count <= 100, attr(node, "AXEnabled") as? Bool == true,
              let p = attr(node, "AXPosition"), let s = attr(node, "AXSize"),
              CFGetTypeID(p) == AXValueGetTypeID(), CFGetTypeID(s) == AXValueGetTypeID() else { return nil }
        var point = CGPoint.zero
        var size = CGSize.zero
        guard AXValueGetValue(p as! AXValue, .cgPoint, &point),
              AXValueGetValue(s as! AXValue, .cgSize, &size), size.width > 0, size.height > 0 else { return nil }
        self.node = node
        self.name = name
        frame = CGRect(origin: point, size: size)
    }

    func check(_ app: NSRunningApplication, _ root: AXUIElement, _ original: AXUIElement) throws {
        try Task.checkCancellation()
        guard app.isActive, CFEqual(try window(root), original),
              let current = ButtonTarget(node), current.frame == frame, current.name == name else {
            throw DoError("The window or button changed. Stopped.")
        }
        var hit: AXUIElement?
        AXUIElementCopyElementAtPosition(root, Float(frame.midX), Float(frame.midY), &hit)
        for _ in 0..<5 {
            guard let element = hit else { break }
            if CFEqual(element, node) { return }
            guard let parent = attr(element, "AXParent"), CFGetTypeID(parent) == AXUIElementGetTypeID() else { break }
            hit = (parent as! AXUIElement)
        }
        throw DoError("Couldn’t verify the visible button. Bring it into view and retry.")
    }
}

func calculatorDisplay(_ value: String) -> String {
    value.filter { !["\u{200e}", "\u{200f}", "\u{061c}"].contains($0) }
        .trimmingCharacters(in: .whitespacesAndNewlines)
}

/// Compare integer results exactly. For fractions allow the rounding of
/// the last decimal place actually displayed by Calculator.
func calculatorMatches(_ text: String, expected: Double, locale: Locale = .current) -> Bool {
    let decimal = locale.decimalSeparator ?? "."
    var normalized = calculatorDisplay(text).replacingOccurrences(of: "−", with: "-")
    if let grouping = locale.groupingSeparator, grouping != decimal {
        normalized = normalized.replacingOccurrences(of: grouping, with: "")
    }
    normalized = normalized.replacingOccurrences(of: decimal, with: ".")
    guard let actual = Double(normalized), actual.isFinite else { return false }
    if expected.rounded() == expected || actual == expected { return actual == expected }
    guard let dot = normalized.firstIndex(of: ".") else { return false }
    let fraction = normalized[normalized.index(after: dot)...]
    guard actual != 0, !fraction.isEmpty, fraction.allSatisfy(\.isNumber) else { return false }
    // Short exact decimals already returned above. Only trust a rounded
    // approximation when at least seven significant digits are visible.
    let significant = normalized.filter(\.isNumber).drop(while: { $0 == "0" })
    guard significant.count >= 7 else { return false }
    let digits = fraction.count
    let rounding = 0.5 * pow(10.0, -Double(digits))
    return abs(actual - expected) <= rounding + expected.ulp
}

func reviewNeeded(plan: Plan, step: Int, display: String?) -> Bool {
    plan.expected == nil || (step == 0 && display != "0")
}

private struct Screen {
    var buttons: [ButtonTarget] = []
    var display: String?
    init(_ window: AXUIElement) async throws {
        var queue = [window]
        for i in 0..<400 {
            if i >= queue.count { break }
            if i % 8 == 0 { await Task.yield(); try Task.checkCancellation() }
            let node = queue[i]
            let role = attr(node, "AXRole") as? String
            if role == "AXButton", let target = ButtonTarget(node) { buttons.append(target) }
            if role == "AXStaticText", attr(node, "AXDescription") as? String == "Edit field" {
                display = (attr(node, "AXValue") as? String).map(calculatorDisplay) ?? display
            }
            if role == "AXScrollArea", let id = attr(node, "AXIdentifier") as? String {
                if id.hasPrefix("StandardInputView;value:") {
                    display = calculatorDisplay(String(id.dropFirst("StandardInputView;value:".count)))
                } else if id == "StandardInputView",
                          let items = attr(node, "AXChildren") as? [AXUIElement],
                          let field = items.first(where: { attr($0, "AXRole") as? String == "AXStaticText" }),
                          let value = attr(field, "AXValue") as? String {
                    display = calculatorDisplay(value)
                }
            }
            if queue.count < 400, let children = attr(node, "AXChildren") as? [AXUIElement] {
                queue.append(contentsOf: children.prefix(400 - queue.count))
            }
        }
    }
    func button(_ name: String) throws -> ButtonTarget {
        let found = buttons.filter { $0.name.caseInsensitiveCompare(name) == .orderedSame }
        guard found.count == 1 else {
            throw DoError(found.isEmpty ? "No “\(name)” button. Available: " + buttons.prefix(12).map(\.name).joined(separator: ", ") : "Multiple “\(name)” buttons. Stopped.")
        }
        return found[0]
    }
}

@MainActor final class Controller: NSObject {
    let hud = NSPanel(contentRect: NSRect(x: 0, y: 0, width: 340, height: 110), styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
    let ring = NSPanel(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
    let title = NSTextField(labelWithString: "")
    let detail = NSTextField(labelWithString: "")
    let approve = NSButton(title: "Click", target: nil, action: nil)
    var approved = false
    var cancelled = false
    var monitor: Any?
    var job: Task<Void, Never>?

    override init() {
        super.init()
        for panel in [hud, ring] {
            panel.level = .floating
            panel.hidesOnDeactivate = false
            panel.isOpaque = false
            panel.backgroundColor = .clear
            panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
            panel.contentView?.wantsLayer = true
            panel.contentView?.layer?.cornerRadius = 12
        }
        ring.ignoresMouseEvents = true
        ring.hasShadow = false
        ring.contentView?.layer?.borderColor = NSColor.systemTeal.cgColor
        ring.contentView?.layer?.borderWidth = 4
        hud.contentView?.layer?.backgroundColor = NSColor(white: 0.11, alpha: 0.97).cgColor
        title.frame = NSRect(x: 14, y: 76, width: 312, height: 20)
        detail.frame = NSRect(x: 14, y: 46, width: 312, height: 25)
        detail.font = .boldSystemFont(ofSize: 17)
        for field in [title, detail] {
            field.textColor = .white
            field.lineBreakMode = .byTruncatingTail
            hud.contentView?.addSubview(field)
        }
        let stop = NSButton(title: "Stop  ⎋", target: self, action: #selector(cancel))
        stop.frame = NSRect(x: 12, y: 9, width: 100, height: 30)
        approve.target = self
        approve.action = #selector(accept)
        approve.frame = NSRect(x: 213, y: 9, width: 115, height: 30)
        hud.contentView?.addSubview(stop)
        hud.contentView?.addSubview(approve)
    }

    @objc func accept() { approved = true; approve.isHidden = true }
    @objc func cancel() { cancelled = true; job?.cancel(); finish() }
    func finish() {
        hud.orderOut(nil)
        ring.orderOut(nil)
        if let monitor { NSEvent.removeMonitor(monitor); self.monitor = nil }
    }

    func highlight(_ rect: CGRect) throws {
        guard let primary = NSScreen.screens.first else { throw DoError("Display unavailable.") }
        let frame = CGRect(x: rect.minX, y: primary.frame.maxY - rect.maxY, width: rect.width, height: rect.height)
        guard let screen = NSScreen.screens.first(where: { $0.frame.contains(frame) }) else { throw DoError("Button is off screen.") }
        let area = screen.visibleFrame
        hud.setFrameOrigin(NSPoint(x: frame.midX > area.midX ? area.minX + 14 : area.maxX - 354, y: area.maxY - 124))
        guard !hud.frame.intersects(frame) else { throw DoError("Button overlaps the Stop panel.") }
        ring.setFrame(frame.insetBy(dx: -4, dy: -4), display: true)
        ring.orderFrontRegardless()
    }

    func execute(_ plan: Plan) async throws -> String {
        defer { finish() }
        guard AXIsProcessTrusted() else {
            AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary)
            throw DoError("Enable Eavesy in System Settings → Privacy & Security → Accessibility, then retry.")
        }
        let isMath = plan.expected != nil
        guard let url = isMath ? URL(string: "file:///System/Applications/Calculator.app") : appURL(plan.app),
              url.pathExtension == "app" else { throw DoError("App not found. Use its installed name.") }
        guard url.lastPathComponent != "Eavesy.app" else { throw DoError("Choose another application.") }
        let config = NSWorkspace.OpenConfiguration()
        config.activates = true
        let app = try await NSWorkspace.shared.openApplication(at: url, configuration: config)
        try Task.checkCancellation()
        if isMath && app.bundleIdentifier != "com.apple.calculator" { throw DoError("Unexpected app.") }
        let root = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetMessagingTimeout(root, 0.3)
        title.stringValue = "Eavesy Do  ·  " + (app.localizedName ?? plan.app)
        detail.stringValue = "Finding buttons…"
        approve.isHidden = true
        hud.center()
        hud.orderFrontRegardless()
        monitor = NSEvent.addGlobalMonitorForEvents(matching: [.keyDown, .leftMouseDown, .rightMouseDown]) { [weak self] _ in self?.cancel() }
        guard monitor != nil else { throw DoError("Couldn’t monitor the stop key. Check Accessibility access.") }
        for _ in 0..<50 {
            try await Task.sleep(for: .milliseconds(100))
            if app.isActive, (try? window(root)) != nil { break }
        }
        try await Task.sleep(for: .milliseconds(350))
        let original = try window(root)
        var history: [String] = []
        let count = plan.goal == nil ? plan.clicks.count : 6
        for index in 0..<count {
            try Task.checkCancellation()
            guard app.isActive, CFEqual(try window(root), original) else { throw DoError("Focus changed. Stopped.") }
            let screen = try await Screen(original)
            let name: String
            if let goal = plan.goal {
                detail.stringValue = "Choosing a button…"
                let names = screen.buttons.prefix(60).map(\.name)
                guard !names.isEmpty else { throw DoError("No accessible buttons found.") }
                #if canImport(FoundationModels)
                guard #available(macOS 26, *) else { throw DoError("Use named clicks on this version of macOS.") }
                guard let suggestion = try await chooseButton(goal: goal, history: history, names: names) else { break }
                name = suggestion
                #else
                throw DoError("Use named clicks on this version of macOS.")
                #endif
            } else { name = plan.clicks[index] }
            let button = try screen.button(name)
            try button.check(app, root, original)
            try highlight(button.frame)
            detail.stringValue = "\(index + 1) / \(count)    \(button.name)"
            let needsReview = reviewNeeded(plan: plan, step: index, display: screen.display)
            if needsReview {
                approved = false
                approve.isHidden = false
                for _ in 0..<600 {
                    try await Task.sleep(for: .milliseconds(100))
                    if approved { break }
                    guard app.isActive else { throw DoError("Focus changed. Stopped.") }
                }
                guard approved else { throw DoError("Review timed out.") }
            } else { try await Task.sleep(for: .milliseconds(550)) }
            try button.check(app, root, original)
            let status = AXUIElementPerformAction(button.node, kAXPressAction as CFString)
            guard status == .success else { throw DoError("Couldn’t press \(name) (Accessibility \(status.rawValue)).") }
            FileHandle.standardOutput.write(Data("pressed\n".utf8))
            history.append(name)
            try await Task.sleep(for: .milliseconds(280))
            ring.orderOut(nil)
        }
        if let expected = plan.expected {
            guard app.isActive, CFEqual(try window(root), original) else { throw DoError("Focus changed before verification.") }
            let value = try await Screen(original).display ?? ""
            guard calculatorMatches(value, expected: expected) else {
                throw DoError("Buttons pressed. Couldn't verify Calculator’s display. Check the result.")
            }
            return "Calculator verified  ·  \(value)"
        }
        return history.isEmpty ? "No matching action found." : "Pressed: " + history.joined(separator: " → ") + ". Check the app for the result."
    }
}
