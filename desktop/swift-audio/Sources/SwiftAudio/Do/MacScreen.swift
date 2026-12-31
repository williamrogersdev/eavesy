import AppKit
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

    /// The part around a pixel with a ring on it, for the card.
    func spot(x: Int, y: Int) -> NSImage? {
        let size = CGSize(width: min(356, image.width), height: min(150, image.height))
        let left = min(max(0, CGFloat(x) - size.width / 2), CGFloat(image.width) - size.width).rounded()
        let top = min(max(0, CGFloat(y) - size.height / 2), CGFloat(image.height) - size.height).rounded()
        guard let part = image.cropping(to: CGRect(origin: CGPoint(x: left, y: top), size: size)), let canvas = Self.canvas(Int(size.width), Int(size.height)) else { return nil }
        canvas.draw(part, in: CGRect(origin: .zero, size: size))
        let ring = CGRect(x: CGFloat(x) - left - 11, y: size.height - (CGFloat(y) - top) - 11, width: 22, height: 22)
        for (width, color) in [(6, CGColor(gray: 0, alpha: 0.7)), (3, CGColor(red: 226 / 255, green: 184 / 255, blue: 102 / 255, alpha: 1))] as [(CGFloat, CGColor)] {
            canvas.setStrokeColor(color)
            canvas.setLineWidth(width)
            canvas.strokeEllipse(in: ring)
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
    case enter = "return", escape, tab, up, down, left, right, pageUp = "page_up", pageDown = "page_down"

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
        }
    }
}

/// The pointer and the keyboard, for what accessibility can't do. Both belong
/// to the app in front, so the agent's app comes forward for that one step and
/// yours comes back after it.
@MainActor enum MacFront {
    static func click(_ point: CGPoint, app: NSRunningApplication, window: AXUIElement) async throws {
        try await with(app, window) {
            guard owner(of: point) == app.processIdentifier else { throw DoError("Something else is in front of that spot, so nothing was clicked.") }
            for kind in [CGEventType.mouseMoved, .leftMouseDown, .leftMouseUp] {
                guard let event = CGEvent(mouseEventSource: nil, mouseType: kind, mouseCursorPosition: point, mouseButton: .left) else { throw DoError("The click couldn't be made.") }
                event.flags = []
                if kind != .mouseMoved { event.setIntegerValueField(.mouseEventClickState, value: 1) }
                event.post(tap: .cghidEventTap)
                usleep(30_000)
            }
        }
    }

    /// Presses a control with its app in front, for one that does nothing behind others.
    static func press(_ node: AXUIElement, app: NSRunningApplication, window: AXUIElement) async throws -> AXError {
        var status = AXError.failure
        try await with(app, window) { status = AXUIElementPerformAction(node, kAXPressAction as CFString) }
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
    static func press(_ key: MacKey, app: NSRunningApplication, window: AXUIElement, into field: AXUIElement?, holding text: String? = nil, spare: AXUIElement?) async throws -> Bool {
        var secret = false
        // Named fields get the cursor before the app comes forward: with a password field
        // focused, macOS would keep the keyboard there from that moment.
        try await with(app, window, focusing: field) {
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
            if let start, MacTask.isSecretField(start) { throw MacTask.inSecret }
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
        try await with(app, window) {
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

    private static func with(_ app: NSRunningApplication, _ window: AXUIElement, focusing field: AXUIElement? = nil, _ body: () throws -> Void) async throws {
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
                try body()
            } catch { failure = error }
            // The app has to take it before it goes back.
            try? await Task.sleep(for: .milliseconds(300))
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
