import AppKit
import Carbon.HIToolbox
import LocalAuthentication
import ScreenCaptureKit

/// A picture of one window, with secret fields blacked out, that an agent can
/// point into by pixel.
struct MacPicture {
    static let longestSide: CGFloat = 1400

    let image: CGImage
    let jpeg: Data
    /// Where the window was, in screen points from the top left.
    let frame: CGRect

    /// The middle of a pixel as a point on screen, or nil outside the picture.
    static func point(x: Int, y: Int, width: Int, height: Int, frame: CGRect) -> CGPoint? {
        guard width > 0, height > 0, (0..<width).contains(x), (0..<height).contains(y) else { return nil }
        return CGPoint(x: frame.minX + (CGFloat(x) + 0.5) * frame.width / CGFloat(width),
                       y: frame.minY + (CGFloat(y) + 0.5) * frame.height / CGFloat(height))
    }

    /// A rectangle on screen as pixels from the picture's bottom left.
    static func pixels(_ area: CGRect, width: Int, height: Int, frame: CGRect) -> CGRect {
        let across = CGFloat(width) / frame.width, down = CGFloat(height) / frame.height
        return CGRect(x: (area.minX - frame.minX) * across, y: (frame.maxY - area.maxY) * down, width: area.width * across, height: area.height * down)
    }

    var result: [String: Any] {
        ["data": jpeg.base64EncodedString(), "mimeType": "image/jpeg", "width": image.width, "height": image.height]
    }

    /// The part around a pixel with a ring on it, for the card. For a drag, the part
    /// with both ends and a line from one to the other.
    func spot(_ from: CGPoint, to end: CGPoint? = nil) -> NSImage? {
        let ends = [from, end ?? from]
        let across = ends.map(\.x), down = ends.map(\.y)
        let size = CGSize(width: min(max(356, across.max()! - across.min()! + 60), CGFloat(image.width)).rounded(.down),
                          height: min(max(150, down.max()! - down.min()! + 60), CGFloat(image.height)).rounded(.down))
        let left = min(max(0, (across[0] + across[1] - size.width) / 2), CGFloat(image.width) - size.width).rounded(.down)
        let top = min(max(0, (down[0] + down[1] - size.height) / 2), CGFloat(image.height) - size.height).rounded(.down)
        guard let part = image.cropping(to: CGRect(origin: CGPoint(x: left, y: top), size: size)), let canvas = Self.canvas(Int(size.width), Int(size.height)) else { return nil }
        canvas.draw(part, in: CGRect(origin: .zero, size: size))
        let marks = (end == nil ? [from] : ends).map { CGPoint(x: $0.x - left, y: size.height - ($0.y - top)) }
        for (width, color) in [(6, CGColor(gray: 0, alpha: 0.7)), (3, CGColor(red: 226 / 255, green: 184 / 255, blue: 102 / 255, alpha: 1))] as [(CGFloat, CGColor)] {
            canvas.setStrokeColor(color)
            canvas.setFillColor(color)
            canvas.setLineWidth(width)
            canvas.strokeEllipse(in: CGRect(x: marks[0].x - 11, y: marks[0].y - 11, width: 22, height: 22))
            guard marks.count == 2 else { continue }
            canvas.strokeLineSegments(between: marks)
            // The end is a filled dot, so you can tell which way it goes.
            let dot = 5 + width / 2
            canvas.fillEllipse(in: CGRect(x: marks[1].x - dot, y: marks[1].y - dot, width: dot * 2, height: dot * 2))
        }
        return canvas.makeImage().map { NSImage(cgImage: $0, size: size) }
    }

    private static func canvas(_ width: Int, _ height: Int) -> CGContext? {
        CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)
    }

    @available(macOS 14.0, *)
    static func take(of pid: pid_t, title: String, frame: CGRect, hiding secrets: [CGRect]) async throws -> MacPicture {
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
        let same = content.windows.filter { window in
            window.owningApplication?.processID == pid && window.windowLayer == 0
                && zip([window.frame.minX, window.frame.minY, window.frame.width, window.frame.height], [frame.minX, frame.minY, frame.width, frame.height]).allSatisfy { abs($0 - $1) < 2 }
        }
        // Two windows in the same place could show the agent the wrong one.
        let named = same.filter { $0.title == title }
        guard let window = named.count == 1 ? named[0] : same.count == 1 ? same[0] : nil else {
            throw DoError("Eavesy couldn't tell which window to take a picture of. Ask the person to move it, then try again.")
        }
        let scale = min(1, longestSide / max(frame.width, frame.height))
        let settings = SCStreamConfiguration()
        settings.width = max(1, Int((frame.width * scale).rounded()))
        settings.height = max(1, Int((frame.height * scale).rounded()))
        settings.showsCursor = false
        settings.ignoreShadowsSingleWindow = true
        let shot = try await SCScreenshotManager.captureImage(contentFilter: SCContentFilter(desktopIndependentWindow: window), configuration: settings)
        guard let canvas = canvas(shot.width, shot.height) else { throw DoError("The picture couldn't be made.") }
        canvas.draw(shot, in: CGRect(x: 0, y: 0, width: shot.width, height: shot.height))
        canvas.setFillColor(CGColor(gray: 0, alpha: 1))
        for secret in secrets { canvas.fill(pixels(secret, width: shot.width, height: shot.height, frame: frame).insetBy(dx: -2, dy: -2)) }
        guard let image = canvas.makeImage(), let jpeg = NSBitmapImageRep(cgImage: image).representation(using: .jpeg, properties: [.compressionFactor: 0.7]) else {
            throw DoError("The picture couldn't be made.")
        }
        return MacPicture(image: image, jpeg: jpeg, frame: frame)
    }
}

/// Keys an agent can ask to press. None of them types anything.
enum MacKey: String, CaseIterable {
    case enter = "return", escape, tab, up, down, left, right, pageUp = "page_up", pageDown = "page_down", home, end, delete

    var code: CGKeyCode {
        switch self {
        case .enter: return 36
        case .escape: return 53
        case .tab: return 48
        case .up: return 126
        case .down: return 125
        case .left: return 123
        case .right: return 124
        case .pageUp: return 116
        case .pageDown: return 121
        case .home: return 115
        case .end: return 119
        case .delete: return 51
        }
    }

    /// Goes from one place to another in a window and sets nothing off.
    var onlyMoves: Bool { self == .tab || self == .pageUp || self == .pageDown }

    var name: String {
        switch self {
        case .enter: return "Return key"
        case .escape: return "Escape key"
        case .tab: return "Tab key"
        case .up, .down, .left, .right: return rawValue.capitalized + " arrow key"
        case .pageUp: return "Page Up key"
        case .pageDown: return "Page Down key"
        case .home, .end, .delete: return rawValue.capitalized + " key"
        }
    }
}

/// The pointer and the keyboard, for what accessibility can't do. Both belong
/// to the app in front, so the agent's app comes forward for that one step and
/// yours comes back after it.
@MainActor enum MacFront {
    /// `still` says no if what's at the spot isn't what you were shown. It runs once the
    /// app is in front, right before the button goes down.
    static func click(_ point: CGPoint, twice: Bool = false, app: NSRunningApplication, window: AXUIElement, spare: AXUIElement?, still: () throws -> Void) async throws {
        try await with(app, window, spare: spare) {
            try tap(point, times: twice ? 2 : 1, app: app, still: still)
        }
    }

    private static func tap(_ point: CGPoint, times: Int, app: NSRunningApplication, still: () throws -> Void) throws {
        try mouse(.mouseMoved, at: point)
        let shown = number(at: point, in: app)
        for click in 1...times {
            // The first click can open something over the spot, also a window of the same app.
            guard let shown, owner(of: point) == app.processIdentifier, number(at: point, in: app) == shown else {
                throw DoError(click == 1 ? "Something else is in front of that spot, so nothing was clicked." : "Something came up over that spot after the first click, so the second wasn't made.")
            }
            if click == 1 { try still() }
            let press = [try event(.leftMouseDown, at: point, click: click), try event(.leftMouseUp, at: point, click: click)]
            press.forEach(post)
        }
    }

    private static func mouse(_ kind: CGEventType, at point: CGPoint, click: Int = 0) throws { post(try event(kind, at: point, click: click)) }

    /// Only making one can fail, so whatever lets go of a button is made before it goes down.
    private static func event(_ kind: CGEventType, at point: CGPoint, click: Int = 0) throws -> CGEvent {
        let button: CGMouseButton = [.rightMouseDown, .rightMouseUp].contains(kind) ? .right : .left
        guard let event = CGEvent(mouseEventSource: nil, mouseType: kind, mouseCursorPosition: point, mouseButton: button) else { throw DoError("The click couldn't be made.") }
        event.flags = []
        if click > 0 { event.setIntegerValueField(.mouseEventClickState, value: Int64(click)) }
        return event
    }

    private static func post(_ event: CGEvent) {
        event.post(tap: .cghidEventTap)
        usleep(30_000)
    }

    /// Drags from one spot to another. If something else has come up at the end, it goes
    /// back and lets go where it began.
    static func drag(_ start: CGPoint, to end: CGPoint, app: NSRunningApplication, window: AXUIElement, spare: AXUIElement?, still: () throws -> Void) async throws {
        try await with(app, window, spare: spare) {
            try mouse(.mouseMoved, at: start)
            guard owner(of: start) == app.processIdentifier, owner(of: end) == app.processIdentifier else { throw DoError("Something else is in front of one of those spots, so nothing was dragged.") }
            try still()
            guard let under = number(at: end, in: app), number(at: start, in: app) == under else { throw DoError("Another window is in front of one of those spots, so nothing was dragged.") }
            let letGo = try event(.leftMouseUp, at: end, click: 1)
            let goBack = [try event(.leftMouseDragged, at: start, click: 1), try event(.leftMouseUp, at: start, click: 1)]
            try mouse(.leftMouseDown, at: start, click: 1)
            // From here the button is down, so nothing may leave before it's up again.
            // Stop makes each wait return at once.
            try? await Task.sleep(for: .milliseconds(150))
            let steps = 20
            for step in 1...steps where !Task.isCancelled {
                let part = CGFloat(step) / CGFloat(steps)
                try? mouse(.leftMouseDragged, at: CGPoint(x: start.x + (end.x - start.x) * part, y: start.y + (end.y - start.y) * part), click: 1)
                await Task.yield()
            }
            // What takes a drop needs a moment to notice.
            try? await Task.sleep(for: .milliseconds(250))
            guard !Task.isCancelled, app.isActive, owner(of: end) == app.processIdentifier, number(at: end, in: app) == under else {
                goBack.forEach(post)
                throw DoError("Something came up over the spot to drop it on, so it was let go where it began. Check the view.")
            }
            post(letGo)
        }
    }

    /// Opens the menu at a spot, hands it over while it's open, and closes it again.
    /// `read` gets nil if no menu came up that Eavesy can read.
    static func menu(at point: CGPoint, app: NSRunningApplication, window: AXUIElement, spare: AXUIElement?, still: () throws -> Void, read: (AXUIElement?) throws -> Void) async throws {
        try await with(app, window, spare: spare) {
            try mouse(.mouseMoved, at: point)
            guard owner(of: point) == app.processIdentifier else { throw DoError("Something else is in front of that spot, so nothing was clicked.") }
            try still()
            let press = [try event(.rightMouseDown, at: point, click: 1), try event(.rightMouseUp, at: point, click: 1)]
            press.forEach(post)
            var menu: AXUIElement?
            for _ in 0..<10 where menu == nil {
                try? await Task.sleep(for: .milliseconds(100))
                menu = openMenu(near: point, in: app)
            }
            defer { if let menu { AXUIElementPerformAction(menu, kAXCancelAction as CFString) } }
            try Task.checkCancellation()
            try read(menu)
        }
    }

    /// Apps say in different ways which menu is open.
    private static func openMenu(near point: CGPoint, in app: NSRunningApplication) -> AXUIElement? {
        let root = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetMessagingTimeout(root, 0.5)
        func value(_ node: AXUIElement, _ key: String) -> CFTypeRef? {
            var found: CFTypeRef?
            return AXUIElementCopyAttributeValue(node, key as CFString, &found) == .success ? found : nil
        }
        func node(_ value: CFTypeRef?) -> AXUIElement? {
            guard let value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
            return (value as! AXUIElement)
        }
        if let menu = (value(root, "AXChildren") as? [AXUIElement])?.first(where: { value($0, "AXRole") as? String == "AXMenu" }) { return menu }
        var starts = [node(value(root, "AXFocusedUIElement"))]
        for offset in [CGPoint.zero, CGPoint(x: 8, y: 8), CGPoint(x: 8, y: -8), CGPoint(x: -8, y: 8), CGPoint(x: -8, y: -8)] {
            var hit: AXUIElement?
            AXUIElementCopyElementAtPosition(root, Float(point.x + offset.x), Float(point.y + offset.y), &hit)
            starts.append(hit)
        }
        for start in starts {
            var next = start
            for _ in 0..<12 {
                guard let here = next else { break }
                if value(here, "AXRole") as? String == "AXMenu" { return here }
                if let menu = node(value(here, "AXShownMenuUIElement")) { return menu }
                next = node(value(here, "AXParent"))
            }
        }
        return nil
    }

    /// Clicks a spot and types there. `ready` looks at where the cursor went, before
    /// anything is typed and again before each piece. `anywhere` is for an agent with
    /// full access, which may type passwords too.
    static func type(_ text: String, at point: CGPoint, anywhere: Bool = false, app: NSRunningApplication, window: AXUIElement, spare: AXUIElement?, still: () throws -> Void, ready: () throws -> Void) async throws {
        try await with(app, window, spare: spare) {
            guard anywhere || !IsSecureEventInputEnabled() else { throw DoError(secureInput) }
            try tap(point, times: 1, app: app, still: still)
            try await Task.sleep(for: .milliseconds(200))
            func check() throws {
                try Task.checkCancellation()
                guard app.isActive, anywhere || !IsSecureEventInputEnabled() else { throw DoError("Something else came forward, so the rest wasn't typed. Check the view.") }
                try ready()
            }
            for (index, line) in text.split(separator: "\n", omittingEmptySubsequences: false).enumerated() {
                if index > 0 {
                    try check()
                    try key(MacKey.enter.code, to: app)
                }
                for part in MacGesture.chunks(line, joined: text.count > 200) {
                    try check()
                    try key(0, typing: part, to: app)
                    try await Task.sleep(for: .milliseconds(10))
                }
            }
        }
    }

    static let secureInput = "macOS is keeping the keyboard for a password somewhere, so nothing was done. Ask the person to finish there first."

    /// Goes to this app alone, so it can't set off a shortcut that works everywhere.
    private static func key(_ code: CGKeyCode, holding flags: CGEventFlags = [], typing text: String? = nil, to app: NSRunningApplication) throws {
        for down in [true, false] {
            guard let event = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down) else { throw DoError("The key couldn't be pressed.") }
            event.flags = flags
            if let text { event.keyboardSetUnicodeString(stringLength: text.utf16.count, unicodeString: Array(text.utf16)) }
            event.postToPid(app.processIdentifier)
            usleep(5_000)
        }
    }

    static func press(_ shortcut: MacShortcut, anywhere: Bool = false, app: NSRunningApplication, window: AXUIElement, spare: AXUIElement?, focusing field: AXUIElement? = nil, still: () async throws -> Void) async throws {
        guard anywhere || shortcut.worksInPages, let code = code(for: shortcut.key) else { throw DoError("That shortcut isn't available here.") }
        try await with(app, window, focusing: field, spare: spare) {
            guard anywhere || !IsSecureEventInputEnabled() else { throw DoError(secureInput) }
            try await still()
            guard app.isActive, anywhere || !IsSecureEventInputEnabled() else { throw DoError("Another app came forward, so no key was pressed.") }
            let flags: [String: CGEventFlags] = ["command": .maskCommand, "shift": .maskShift, "option": .maskAlternate, "control": .maskControl]
            try key(code, holding: CGEventFlags(shortcut.held.compactMap { flags[$0] }), to: app)
        }
    }

    /// Reads what an app only tells while it's in front: what has its cursor, and which
    /// of its menu commands work now.
    static func glance(_ app: NSRunningApplication, _ window: AXUIElement, spare: AXUIElement?, _ read: () async throws -> Void) async throws {
        try await with(app, window, spare: spare, read)
    }

    /// Where a letter is on your keyboard while Command is down. It moves between layouts.
    private static func code(for key: String) -> CGKeyCode? {
        if let named = MacKey(rawValue: key) { return named.code }
        guard let source = TISCopyCurrentASCIICapableKeyboardLayoutInputSource()?.takeRetainedValue(),
              let property = TISGetInputSourceProperty(source, kTISPropertyUnicodeKeyLayoutData) else { return nil }
        let data = Unmanaged<CFData>.fromOpaque(property).takeUnretainedValue() as Data
        return data.withUnsafeBytes { bytes -> CGKeyCode? in
            guard let layout = bytes.bindMemory(to: UCKeyboardLayout.self).baseAddress else { return nil }
            return (0..<50).first { code in
                var dead: UInt32 = 0, length = 0
                var characters = [UniChar](repeating: 0, count: 4)
                let status = UCKeyTranslate(layout, UInt16(code), UInt16(kUCKeyActionDown), UInt32(cmdKey >> 8) & 0xFF, UInt32(LMGetKbdType()), OptionBits(kUCKeyTranslateNoDeadKeysMask), &dead, characters.count, &length, &characters)
                return status == noErr && String(utf16CodeUnits: characters, count: length).lowercased() == key
            }.map { CGKeyCode($0) }
        }
    }

    /// Presses a control with its app in front, for one that does nothing behind others.
    static func press(_ node: AXUIElement, app: NSRunningApplication, window: AXUIElement, spare: AXUIElement?, still: () async throws -> Void = {}) async throws -> AXError {
        var status = AXError.failure
        try await with(app, window, spare: spare) {
            try await still()
            guard app.isActive else { throw DoError("Another app came forward, so nothing was pressed.") }
            status = AXUIElementPerformAction(node, kAXPressAction as CFString)
        }
        return status
    }

    /// How long since you touched the keyboard or the pointer.
    static var idle: TimeInterval {
        CGEventType(rawValue: ~0).map { CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: $0) } ?? 0
    }

    /// Brings a window forward for you, and leaves it there.
    static func show(_ app: NSRunningApplication, _ window: AXUIElement) {
        AXUIElementSetAttributeValue(window, "AXMinimized" as CFString, kCFBooleanFalse)
        bringForward(app)
        AXUIElementPerformAction(window, kAXRaiseAction as CFString)
    }

    /// Whether a window of this app is what you see at a point. Menus, alerts
    /// and Eavesy's own cards float above windows and don't count.
    static func isShowing(_ point: CGPoint, of pid: pid_t) -> Bool {
        let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        let top = windows.first { window in
            guard window[kCGWindowLayer as String] as? Int == 0, let bounds = window[kCGWindowBounds as String] as? NSDictionary,
                  let frame = CGRect(dictionaryRepresentation: bounds) else { return false }
            return frame.contains(point) && (window[kCGWindowAlpha as String] as? Double ?? 1) > 0
        }
        return top?[kCGWindowOwnerPID as String] as? pid_t == pid
    }

    /// True when the key led into a field for a secret, which was left again.
    /// macOS keeps the keyboard with such a field: your app couldn't come back,
    /// and the next keys would go nowhere.
    static func press(_ key: MacKey, anywhere: Bool = false, app: NSRunningApplication, window: AXUIElement, into field: AXUIElement?, holding text: String? = nil, spare: AXUIElement?) async throws -> Bool {
        var secret = false
        // Named fields get the cursor before the app comes forward: with a password field
        // focused, macOS would keep the keyboard there from that moment.
        try await with(app, window, focusing: field, spare: spare) {
            guard anywhere || !IsSecureEventInputEnabled() else { throw DoError(secureInput) }
            if let field {
                AXUIElementSetAttributeValue(field, "AXFocused" as CFString, kCFBooleanTrue)
                usleep(80_000)
                var focused: CFTypeRef?
                AXUIElementCopyAttributeValue(field, "AXFocused" as CFString, &focused)
                guard focused as? Bool == true else { throw DoError("The cursor didn't go into that field, so no key was pressed.") }
                if let text { try retype(text, in: field, app: app) }
            }
            guard app.isActive else { throw DoError("Another app came forward, so no key was pressed.") }
            let start = focus(in: app)
            if !anywhere, let start, MacTask.isSecretField(start) { throw MacTask.inSecret }
            for down in [true, false] {
                guard let event = CGEvent(keyboardEventSource: nil, virtualKey: key.code, keyDown: down) else { throw DoError("The key couldn't be pressed.") }
                event.flags = []
                event.post(tap: .cghidEventTap)
                usleep(30_000)
            }
            usleep(150_000)
            if let now = focus(in: app), MacTask.isSecretField(now) {
                leave(now, for: [field, start, spare])
                secret = true
            }
        }
        return secret
    }

    /// Types into a password field with real keys: Safari never tells the page when
    /// accessibility fills one, so the page would save it as empty. They go to
    /// this app alone, and the cursor leaves the field afterwards.
    static func type(_ text: String, app: NSRunningApplication, window: AXUIElement, into field: AXUIElement, spare: AXUIElement?) async throws {
        try await with(app, window, spare: spare) {
            AXUIElementSetAttributeValue(field, "AXFocused" as CFString, kCFBooleanTrue)
            usleep(80_000)
            func ready() -> Bool {
                var focused: CFTypeRef?
                AXUIElementCopyAttributeValue(field, "AXFocused" as CFString, &focused)
                return app.isActive && focused as? Bool == true
            }
            guard ready() else { throw DoError("The cursor didn't go into that field, so nothing was typed.") }
            AXUIElementSetAttributeValue(field, "AXValue" as CFString, "" as CFString)
            defer { leave(field, for: [spare]) }
            for part in MacPolicy.keystrokes(text) {
                guard ready() else { throw DoError("The cursor left that field while Eavesy typed, so it may hold only part of it. Ask the person to check.") }
                try send(part, to: app)
            }
            // The page has to take the last of it before the cursor goes.
            usleep(150_000)
        }
    }

    /// Writes an address again with real keys. Over a page that's already open, Safari
    /// forgets one that accessibility wrote and Return loads the old page once more.
    private static func retype(_ text: String, in field: AXUIElement, app: NSRunningApplication) throws {
        func ready() -> Bool {
            var focused: CFTypeRef?
            AXUIElementCopyAttributeValue(field, "AXFocused" as CFString, &focused)
            return app.isActive && focused as? Bool == true
        }
        var all = CFRange(location: 0, length: (value(of: field) ?? "").utf16.count)
        if let range = AXValueCreate(.cfRange, &all) { AXUIElementSetAttributeValue(field, "AXSelectedTextRange" as CFString, range) }
        for part in MacPolicy.keystrokes(text) {
            guard ready() else { throw DoError("The cursor left the address bar while Eavesy typed, so no key was pressed.") }
            try send(part, to: app)
        }
        usleep(80_000)
        guard ready() else { throw DoError("The cursor left the address bar while Eavesy typed, so no key was pressed.") }
        // Forward Delete drops what the browser added to finish the address. With nothing added it does nothing.
        for down in [true, false] {
            guard let event = CGEvent(keyboardEventSource: nil, virtualKey: 117, keyDown: down) else { throw DoError("The key couldn't be pressed.") }
            event.flags = []
            event.postToPid(app.processIdentifier)
            usleep(30_000)
        }
        usleep(80_000)
        guard ready(), value(of: field) == text else { throw DoError("The address didn't stay in the address bar, so no key was pressed.") }
    }

    private static func send(_ part: [UniChar], to app: NSRunningApplication) throws {
        for down in [true, false] {
            guard let event = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: down) else { throw DoError("The keys couldn't be pressed.") }
            event.flags = []
            event.keyboardSetUnicodeString(stringLength: part.count, unicodeString: part)
            event.postToPid(app.processIdentifier)
            usleep(8_000)
        }
    }

    private static func value(of field: AXUIElement) -> String? {
        var held: CFTypeRef?
        AXUIElementCopyAttributeValue(field, "AXValue" as CFString, &held)
        return held as? String
    }

    private static func focus(in app: NSRunningApplication) -> AXUIElement? {
        let root = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetMessagingTimeout(root, 0.5)
        var found: CFTypeRef?
        guard AXUIElementCopyAttributeValue(root, "AXFocusedUIElement" as CFString, &found) == .success, let found,
              CFGetTypeID(found) == AXUIElementGetTypeID() else { return nil }
        return (found as! AXUIElement)
    }

    /// Moves the cursor to a text field: macOS lets go of the keyboard only then,
    /// not when it goes to the page or just out of the secret one.
    private static func leave(_ secret: AXUIElement, for others: [AXUIElement?]) {
        for case let other? in others where MacTask.isPlainField(other) {
            if AXUIElementSetAttributeValue(other, "AXFocused" as CFString, kCFBooleanTrue) == .success { return }
        }
        AXUIElementSetAttributeValue(secret, "AXFocused" as CFString, kCFBooleanFalse)
    }

    /// `spare` is a text field to go to if the cursor ends up in one for a secret.
    private static func with(_ app: NSRunningApplication, _ window: AXUIElement, focusing field: AXUIElement? = nil, spare: AXUIElement?, _ body: () async throws -> Void) async throws {
        try await waitForAPause()
        if let field { AXUIElementSetAttributeValue(field, "AXFocused" as CFString, kCFBooleanTrue) }
        let before = NSWorkspace.shared.frontmostApplication
        let pointer = CGEvent(source: nil)?.location
        bringForward(app)
        AXUIElementPerformAction(window, kAXRaiseAction as CFString)
        var came = false
        for _ in 0..<20 where !came {
            try await Task.sleep(for: .milliseconds(100))
            came = app.isActive
            if !came { bringForward(app) }
        }
        var failure: Error? = came ? nil : DoError("The app didn't come forward, so nothing was done.")
        if came {
            do {
                try Task.checkCancellation()
                try MacGuard.checkLock()
                try await body()
            } catch { failure = error }
            // The app has to take it before it goes back.
            try? await Task.sleep(for: .milliseconds(300))
            // A click can end in a field for a secret too, even one that failed.
            if before != app, let now = focus(in: app), MacTask.isSecretField(now) { leave(now, for: [spare]) }
        }
        if let pointer { CGWarpMouseCursorPosition(pointer) }
        if let before, before != app, !before.isTerminated {
            for _ in 0..<15 where !before.isActive {
                bringForward(before)
                try? await Task.sleep(for: .milliseconds(100))
            }
        }
        if let failure { throw failure }
    }

    /// Never takes the pointer or the keyboard while you're using them.
    private static func waitForAPause() async throws {
        guard let any = CGEventType(rawValue: ~0) else { return }
        for _ in 0..<240 {
            if CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: any) >= 1.5 { return }
            try await Task.sleep(for: .milliseconds(500))
        }
        throw DoError("The person is using the Mac, so nothing was done. Try again later.")
    }

    private static func bringForward(_ app: NSRunningApplication) {
        // The app to go back to may be one macOS keeps from Eavesy.
        if AXUIElementSetAttributeValue(AXUIElementCreateApplication(app.processIdentifier), "AXFrontmost" as CFString, kCFBooleanTrue) == .apiDisabled { app.activate() }
    }

    private static func owner(of point: CGPoint) -> pid_t? {
        var hit: AXUIElement?
        guard AXUIElementCopyElementAtPosition(AXUIElementCreateSystemWide(), Float(point.x), Float(point.y), &hit) == .success, let hit else { return frontOwner(of: point) }
        var pid: pid_t = 0
        return AXUIElementGetPid(hit, &pid) == .success ? pid : nil
    }

    /// Which of an app's windows is on top there. What follows the pointer in a drag doesn't count.
    private static func number(at point: CGPoint, in app: NSRunningApplication) -> Int? {
        let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        return windows.first { window in
            guard window[kCGWindowOwnerPID as String] as? pid_t == app.processIdentifier, (window[kCGWindowLayer as String] as? Int ?? 0) < Int(CGWindowLevelForKey(.draggingWindow)),
                  let bounds = window[kCGWindowBounds as String] as? NSDictionary, let frame = CGRect(dictionaryRepresentation: bounds) else { return false }
            return frame.contains(point)
        }?[kCGWindowNumber as String] as? Int
    }

    /// Whose window is on top there. Asking accessibility about the whole
    /// screen can fail when macOS allows Eavesy only some apps.
    private static func frontOwner(of point: CGPoint) -> pid_t? {
        let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        let top = windows.first { window in
            guard let bounds = window[kCGWindowBounds as String] as? NSDictionary, let frame = CGRect(dictionaryRepresentation: bounds) else { return false }
            return frame.contains(point) && (window[kCGWindowAlpha as String] as? Double ?? 1) > 0
        }
        return top?[kCGWindowOwnerPID as String] as? pid_t
    }
}

/// Since macOS 27.3 you can allow Eavesy some apps and not others, or have
/// macOS ask you the first time. `AXIsProcessTrusted` says yes either way, and
/// a call to an app that isn't allowed comes back as `apiDisabled`.
enum MacBlock {
    static func blocks(_ root: AXUIElement) -> Bool {
        var role: CFTypeRef?
        return AXUIElementCopyAttributeValue(root, "AXRole" as CFString, &role) == .apiDisabled
    }

    /// Where typing and clicking in other apps is allowed.
    static var place: String { "System Settings → Privacy & Security → \(PermissionGuide.controlList)" }

    /// Eavesy asks, as it does everywhere else: with the card of what to click beside System Settings.
    static func askForAccess() {
        try? FileHandle.standardOutput.write(contentsOf: Data("access\n".utf8))
    }

    static func error(_ name: String) -> DoError {
        DoError("macOS isn't letting Eavesy use \(name). To allow it, open \(place), then add \(name) under Eavesy.")
    }
}

/// macOS's own prompts for a password, Touch ID or a permission. It takes the answer
/// only from you, so Eavesy says so rather than trying.
enum MacGuard {
    private static let owners: Set<String> = ["SecurityAgent", "coreauthd", "coreautha", "LocalAuthenticationRemoteService", "UserNotificationCenter", "universalAccessAuthWarn"]

    static var isAsking: Bool {
        let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        return windows.contains { owners.contains($0[kCGWindowOwnerName as String] as? String ?? "") }
    }

    static var isLocked: Bool {
        (CGSessionCopyCurrentDictionary() as? [String: Any])?["CGSSessionScreenIsLocked"] as? Bool == true
    }

    /// Asked again right before anything is read or done: a step can wait minutes first.
    static func checkLock() throws {
        guard !isLocked else { throw DoError("The Mac is locked, so nothing was done. Ask the person to unlock it.") }
    }
}

/// A window with a yes in it.
class PersonPanel: NSPanel {
    override func sendEvent(_ event: NSEvent) { Person.handle(event) { super.sendEvent($0) } }
}

/// Makes sure a yes came from you. A program that can click could press a button too, but
/// what it posts carries its process number, and your mouse and keyboard have none.
@MainActor enum Person {
    /// The click or key one of Eavesy's windows is handling right now. NSApp.currentEvent
    /// won't do: it keeps the last one, so a press through accessibility could pass as it.
    private static var handling: NSEvent?

    static func handle(_ event: NSEvent, _ pass: (NSEvent) -> Void) {
        let before = handling
        handling = event
        defer { handling = before }
        pass(event)
    }

    /// VoiceOver and other helpers press buttons without either, so those are asked for a
    /// fingerprint or password instead.
    static func confirm(_ reason: String, then act: @escaping @MainActor () -> Void) {
        if let event = handling, [.leftMouseUp, .leftMouseDown, .keyDown].contains(event.type),
           let source = event.cgEvent, source.getIntegerValueField(.eventSourceUnixProcessID) == 0 { return act() }
        Task { if await authenticate(reason) { act() } }
    }

    static func authenticate(_ reason: String) async -> Bool {
        (try? await LAContext().evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason)) == true
    }

    /// For Settings: ends with 0 only if it was you.
    nonisolated static func run(_ reason: String) -> Never {
        Task { @MainActor in exit(await authenticate(reason) ? 0 : 1) }
        dispatchMain()
    }
}
