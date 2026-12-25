import AppKit


private func attr(_ node: AXUIElement, _ key: String) -> CFTypeRef? {
    var result: CFTypeRef?
    guard AXUIElementCopyAttributeValue(node, key as CFString, &result) == .success else { return nil }
    return result
}

// An unavailable value alone is never proof that the field is empty.
private func matchesText(_ field: AXUIElement, _ expected: String) -> Bool {
    var value: CFTypeRef?
    let status = AXUIElementCopyAttributeValue(field, "AXValue" as CFString, &value)
    if let value { return status == .success && value as? String == expected }
    return expected.isEmpty && (status == .noValue || status == .success)
        && attr(field, "AXNumberOfCharacters") as? Int == 0
}

private func window(_ root: AXUIElement) throws -> AXUIElement {
    guard let value = attr(root, "AXFocusedWindow"), CFGetTypeID(value) == AXUIElementGetTypeID() else {
        if MacBlock.blocks(root) {
            var pid: pid_t = 0
            AXUIElementGetPid(root, &pid)
            throw MacBlock.error(NSRunningApplication(processIdentifier: pid)?.localizedName ?? "this app")
        }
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
    var editor: AXUIElement?
    var truncated = false
    var searches: [AXUIElement] = []
    init(_ window: AXUIElement, toolbarOnly: Bool = false) async throws {
        var queue = [window]
        for i in 0..<400 {
            if i >= queue.count { break }
            if i % 8 == 0 { await Task.yield(); try Task.checkCancellation() }
            let node = queue[i]
            let role = attr(node, "AXRole") as? String
            if role == "AXTextArea" { editor = node }
            if role == "AXTextField", attr(node, "AXSubrole") as? String == "AXSearchField" {
                searches.append(node)
            }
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
            if let children = attr(node, "AXChildren") as? [AXUIElement] {
                // Only toolbar search fields are eligible. Don't enumerate message
                // lists, folders or document contents when checking uniqueness.
                let children = toolbarOnly && i == 0
                    ? children.filter { attr($0, "AXRole") as? String == "AXToolbar" }
                    : children
                if children.count > 400 - queue.count { truncated = true }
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
        if hud.frame.intersects(frame) {
            hud.setFrameOrigin(NSPoint(x: hud.frame.minX, y: area.minY + 14))
        }
        guard !hud.frame.intersects(frame) else { throw DoError("The target overlaps the Stop panel.") }
        ring.setFrame(frame.insetBy(dx: -4, dy: -4), display: true)
        ring.orderFrontRegardless()
    }

    var localMonitor: Any?
    var lastResult: String?
    var progress: ((Int, String) -> Void)?
    var stage = ""

    var agentProposed = false
    func report(_ event: String) {
        let event = agentProposed ? "agent." + event : event
        FileHandle.standardOutput.write(Data((event + "\n").utf8))
    }

    func review(_ check: () throws -> Void) async throws {
        approved = false
        approve.isHidden = false
        defer { approve.isHidden = true }
        for _ in 0..<600 {
            try await Task.sleep(for: .milliseconds(100))
            try check()
            if approved { return }
        }
        throw DoError("Review timed out.")
    }

    func execute(_ workflow: DoWorkflow, browser: DoBrowser) async throws -> String {
        defer {
            finish()
            if let localMonitor { NSEvent.removeMonitor(localMonitor); self.localMonitor = nil }
            if cancelled { browser.view.stopLoading() }
        }
        if browser.workspace != nil {
            guard workflow.browserOnly else { throw DoError("Mac apps require foreground control.") }
        } else {
            let events: NSEvent.EventTypeMask = [.keyDown, .leftMouseDown, .rightMouseDown]
            monitor = NSEvent.addGlobalMonitorForEvents(matching: events) { [weak self] _ in self?.cancel() }
            localMonitor = NSEvent.addLocalMonitorForEvents(matching: events) { [weak self] event in
                if event.type == .keyDown || event.window !== self?.hud { self?.cancel() }
                return event
            }
            guard monitor != nil, localMonitor != nil else { throw DoError("Couldn’t monitor the stop key. Check Accessibility access.") }
            approve.isHidden = true
            hud.center()
            hud.orderFrontRegardless()
        }
        var summary = ""
        for (i, step) in workflow.steps.enumerated() {
            try Task.checkCancellation()
            try await browser.workspace?.checkpoint()
            stage = "Step \(i+1) of \(workflow.steps.count)"
            title.stringValue = stage
            detail.stringValue = "Preparing…"
            func resolve(_ value: String) throws -> String {
                guard ["the result", "the answer"].contains(value.lowercased()) else { return DoWorkflow.unquote(value) }
                guard let lastResult else { throw DoError("Calculate a result first.") }
                return lastResult
            }
            switch step {
            case .native(let plan):
                summary = try await native(plan)
            case .launch(let name):
                guard let url = appURL(name), url.lastPathComponent != "Eavesy.app" else { throw DoError("Choose another app.") }
                detail.stringValue = "Open " + name
                let opened = try await NSWorkspace.shared.openApplication(at: url, configuration: .init())
                try await Task.sleep(for: .milliseconds(450))
                guard opened.isActive else { throw DoError("Couldn’t activate " + name) }
                summary = "Opened " + name
            case .search(let app, let value):
                try await search(app, text: resolve(value))
                summary = "Entered the search in " + app
            case .pageNote:
                try await writeNote(browser.pageReference())
                summary = "Entered the website title and link in TextEdit."
            case .note(let value):
                try await writeNote(resolve(value))
                summary = "Entered text in a new TextEdit draft."
            case .visit(let url):
                progress?(i + 1, url.host ?? "Website")
                detail.stringValue = "Opening " + (url.host ?? "website")
                try await browser.visit(url)
                summary = "Opened " + (url.host ?? "website")
            case .fill(let name, let value):
                progress?(i + 1, "Type into " + name)
                try await browser.act(label: name, text: resolve(value), runner: self)
                summary = "Entered text in " + name
            case .click(let label):
                progress?(i + 1, "Click " + label)
                try await browser.act(label: label, text: nil, runner: self)
                summary = "Clicked " + label + ". Check the page for the result."
            }
            try Task.checkCancellation()
        }
        return workflow.steps.count > 1 ? "\(workflow.steps.count) steps · " + summary : summary
    }

    private func requireAccess() throws {
        guard AXIsProcessTrusted() else {
            AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary)
            throw DoError("Enable Eavesy in System Settings → Privacy & Security → Accessibility, then retry.")
        }
    }

    private func search(_ name: String, text: String) async throws {
        try requireAccess()
        guard !text.isEmpty, let url = appURL(name),
              ["/System/Applications/Calendar.app", "/System/Applications/Mail.app",
               "/System/Applications/Notes.app", "/System/Library/CoreServices/Finder.app"].contains(url.path) else {
            throw DoError("Use an empty search box in Calendar, Mail, Finder or Notes.")
        }
        detail.stringValue = "Searching " + name
        let app = try await NSWorkspace.shared.openApplication(at: url, configuration: .init())
        guard app.bundleURL?.path == url.path else { throw DoError("Unexpected app.") }
        let root = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetMessagingTimeout(root, 0.3)
        for _ in 0..<25 {
            try await Task.sleep(for: .milliseconds(130))
            guard app.isActive, let win = try? window(root) else { continue }
            let screen = try await Screen(win, toolbarOnly: true)
            guard !screen.truncated, screen.searches.count == 1, let field = screen.searches.first else { break }
            guard let position = attr(field, "AXPosition"), let size = attr(field, "AXSize"),
                  CFGetTypeID(position) == AXValueGetTypeID(), CFGetTypeID(size) == AXValueGetTypeID() else { break }
            var point = CGPoint.zero
            var bounds = CGSize.zero
            guard AXValueGetValue(position as! AXValue, .cgPoint, &point),
                  AXValueGetValue(size as! AXValue, .cgSize, &bounds) else { break }
            try highlight(CGRect(origin: point, size: bounds))
            defer { ring.orderOut(nil) }
            try await Task.sleep(for: .milliseconds(650))
            guard app.isActive, CFEqual(try window(root), win),
                  attr(field, "AXSubrole") as? String == "AXSearchField",
                  matchesText(field, ""),
                  AXUIElementSetAttributeValue(field, "AXValue" as CFString, text as CFString) == .success else { break }
            try await Task.sleep(for: .milliseconds(300))
            guard app.isActive, CFEqual(try window(root), win), attr(field, "AXValue") as? String == text else {
                throw DoError("Check the search text in " + name)
            }
            report("typed")
            return
        }
        if MacBlock.blocks(root) { throw MacBlock.error(name) }
        throw DoError("Show one empty toolbar search field in " + name + " first.")
    }

    private func writeNote(_ text: String) async throws {
        try requireAccess()
        detail.stringValue = "Opening a new TextEdit draft"
        let folder = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Eavesy/Drafts")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let file = folder.appendingPathComponent("Eavesy-\(UUID().uuidString).txt")
        try Data().write(to: file, options: .withoutOverwriting)
        let app = try await NSWorkspace.shared.open([file], withApplicationAt: URL(fileURLWithPath: "/System/Applications/TextEdit.app"), configuration: .init())
        let root = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetMessagingTimeout(root, 0.3)
        func owns(_ win: AXUIElement) -> Bool {
            guard app.isActive, app.bundleIdentifier == "com.apple.TextEdit",
                  let document = attr(win, "AXDocument") as? String, let url = URL(string: document), url.isFileURL else { return false }
            return url.standardizedFileURL.path == file.standardizedFileURL.path
        }
        for _ in 0..<50 {
            try await Task.sleep(for: .milliseconds(100))
            guard let win = try? window(root), owns(win),
                  let field = try await Screen(win).editor,
                  let p = attr(field, "AXPosition"), let size = attr(field, "AXSize"),
                  CFGetTypeID(p) == AXValueGetTypeID(), CFGetTypeID(size) == AXValueGetTypeID() else { continue }
            var origin = CGPoint.zero
            var bounds = CGSize.zero
            guard AXValueGetValue(p as! AXValue, .cgPoint, &origin),
                  AXValueGetValue(size as! AXValue, .cgSize, &bounds) else { continue }
            detail.stringValue = "Typing in TextEdit"
            try highlight(CGRect(origin: origin, size: CGSize(width: min(bounds.width, 280), height: min(bounds.height, 44))))
            defer { ring.orderOut(nil) }
            try await Task.sleep(for: .milliseconds(600))
            var offset = text.startIndex
            while offset < text.endIndex {
                try Task.checkCancellation()
                let end = text.index(offset, offsetBy: 16, limitedBy: text.endIndex) ?? text.endIndex
                guard owns(win), CFEqual(try window(root), win), matchesText(field, String(text[..<offset])),
                      AXUIElementSetAttributeValue(field, "AXValue" as CFString, String(text[..<end]) as CFString) == .success else {
                    throw DoError("Draft or focus changed. Check TextEdit.")
                }
                offset = end
                try await Task.sleep(for: .milliseconds(45))
            }
            guard owns(win), attr(field, "AXValue") as? String == text else { throw DoError("Could not verify the draft.") }
            report("typed")
            return
        }
        if MacBlock.blocks(root) { throw MacBlock.error("TextEdit") }
        throw DoError("Couldn’t identify the new TextEdit document.")
    }

    private func native(_ plan: Plan) async throws -> String {
        try requireAccess()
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
        title.stringValue = stage + " · " + (app.localizedName ?? plan.app)
        detail.stringValue = "Finding buttons…"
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
            let routine = routineButton(bundle: app.bundleIdentifier, path: app.bundleURL?.path, name: name)
            // Calculator steps are generated from arithmetic and checked against
            // the expected result. Review All Clear if the display is nonzero.
            if (needsReview || (agentProposed && !isMath)) && !routine {
                try await review {
                    guard app.isActive else { throw DoError("Focus changed. Stopped.") }
                }
            } else { try await Task.sleep(for: .milliseconds(550)) }
            try button.check(app, root, original)
            let status = AXUIElementPerformAction(button.node, kAXPressAction as CFString)
            guard status == .success else { throw DoError("Couldn’t press \(name) (Accessibility \(status.rawValue)).") }
            report("pressed")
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
            lastResult = value
            return "Calculator verified  ·  \(value)"
        }
        return history.isEmpty ? "No matching action found." : "Pressed: " + history.joined(separator: " → ") + ". Check the app for the result."
    }
}

// A button's title alone is never enough to grant unattended operation.
// Restrict automatic navigation to known system apps and their own windows.
func routineButton(bundle: String?, path: String?, name: String) -> Bool {
    switch (bundle, path) {
    case ("com.apple.iCal", "/System/Applications/Calendar.app"):
        return ["today", "next month", "previous month", "next week", "previous week", "next day", "previous day"].contains(name.lowercased())
    case ("com.apple.calculator", "/System/Applications/Calculator.app"):
        return ["show sidebar", "hide sidebar", "add", "subtract", "multiply", "divide", "point", "equals", "percent", "change sign"].contains(name.lowercased()) || (name.count == 1 && "0123456789".contains(name))
    case ("com.apple.finder", "/System/Library/CoreServices/Finder.app"):
        return ["back", "forward", "show sidebar", "hide sidebar"].contains(name.lowercased())
    default: return false
    }
}
