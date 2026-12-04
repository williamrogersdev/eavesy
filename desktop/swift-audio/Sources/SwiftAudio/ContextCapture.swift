import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers

// Captures structured context from the user's currently focused window:
// app metadata, active browser URL, selected text, bounded Accessibility text
// tree, and a focused-window JPEG screenshot via ScreenCaptureKit.
//
// Invoked via: `SwiftAudio --snapshot [--out <abs .jpg>]`

struct SnapshotPermissions {
    let screen: Bool
    let accessibility: Bool
}

struct FrontmostWindowInfo {
    let appName: String
    let bundleId: String?
    let pid: pid_t
    let windowId: CGWindowID?
    let windowTitle: String?
}

struct CapturedContextMetadata {
    let appName: String
    let bundleId: String?
    let windowTitle: String?
    let url: String?
    let selectedText: String?
    let axText: String?
    let redacted: Bool
    let permissions: SnapshotPermissions
    let windowId: CGWindowID?
    let pid: pid_t?
}

// Thread-safe box to pass values out of async completion handlers under Swift 6.
private final class ResultBox<T>: @unchecked Sendable {
    private let lock = NSLock()
    private var storage: T

    init(_ initial: T) {
        self.storage = initial
    }

    func set(_ value: T) {
        lock.lock()
        storage = value
        lock.unlock()
    }

    func get() -> T {
        lock.lock()
        defer { lock.unlock() }
        return storage
    }
}

enum ContextCapture {
    // Best-effort denylist of credential managers & password apps. Users can also
    // toggle off screenshot/selection/UI text per capture in ScreenContextView.
    private static let sensitiveBundlePrefixes = [
        "com.1password.",
        "com.bitwarden.",
        "com.apple.keychainaccess",
        "com.apple.passwords",
        "com.agilebits.",
        "com.dashlane.",
        "com.lastpass.",
        "com.callsign.",
        "com.keepersecurity.",
        "org.keepassx.",
        "org.keepassxc.",
        "in.sinew.enpass",
        "com.siber.roboform",
        "com.nordpass.",
    ]

    private static let privateWindowMarkers = [
        "incognito",
        "inprivate",
        "private browsing",
        "(private)",
        "— private",
    ]

    private static let textRoles: Set<String> = [
        "AXStaticText",
        "AXTextArea",
        "AXTextField",
        "AXHeading",
        "AXLink",
        "AXWebArea",
        "AXCell",
        "AXRow",
        "AXButton",
        "AXTabGroup",
    ]

    static func isSensitiveApp(bundleId: String?, windowTitle: String? = nil) -> Bool {
        if let bundleId = bundleId?.lowercased(), !bundleId.isEmpty,
            sensitiveBundlePrefixes.contains(where: { bundleId.hasPrefix($0) })
        {
            return true
        }
        if let title = windowTitle?.lowercased(), !title.isEmpty,
            privateWindowMarkers.contains(where: { title.contains($0) })
        {
            return true
        }
        return false
    }

    static func frontmostWindowInfo() -> FrontmostWindowInfo? {
        guard let app = NSWorkspace.shared.frontmostApplication else {
            return nil
        }
        let pid = app.processIdentifier
        let appName = app.localizedName ?? app.bundleIdentifier ?? "Unknown App"
        let bundleId = app.bundleIdentifier

        var windowId: CGWindowID?
        var windowTitle: String?

        if let windowList = CGWindowListCopyWindowInfo(
            [.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]
        {
            for info in windowList {
                guard
                    let ownerPid = info[kCGWindowOwnerPID as String] as? pid_t,
                    ownerPid == pid,
                    let layer = info[kCGWindowLayer as String] as? Int,
                    layer == 0
                else { continue }

                if let bounds = info[kCGWindowBounds as String] as? [String: Any],
                    let width = bounds["Width"] as? Double,
                    let height = bounds["Height"] as? Double,
                    width < 40 || height < 40
                {
                    continue
                }

                if let num = info[kCGWindowNumber as String] as? UInt32 {
                    windowId = CGWindowID(num)
                }
                if let name = info[kCGWindowName as String] as? String, !name.isEmpty {
                    windowTitle = name
                }
                break
            }
        }

        return FrontmostWindowInfo(
            appName: appName,
            bundleId: bundleId,
            pid: pid,
            windowId: windowId,
            windowTitle: windowTitle)
    }

    static func captureMetadata(axMaxChars: Int = 10_000) -> CapturedContextMetadata {
        let screenPerm = CGPreflightScreenCaptureAccess()
        let axPerm = AXIsProcessTrusted()
        let perms = SnapshotPermissions(screen: screenPerm, accessibility: axPerm)

        guard let front = frontmostWindowInfo() else {
            return CapturedContextMetadata(
                appName: "Unknown App",
                bundleId: nil,
                windowTitle: nil,
                url: nil,
                selectedText: nil,
                axText: nil,
                redacted: false,
                permissions: perms,
                windowId: nil,
                pid: nil)
        }

        if isSensitiveApp(bundleId: front.bundleId, windowTitle: front.windowTitle) {
            return CapturedContextMetadata(
                appName: front.appName,
                bundleId: front.bundleId,
                windowTitle: nil,
                url: nil,
                selectedText: nil,
                axText: nil,
                redacted: true,
                permissions: perms,
                windowId: front.windowId,
                pid: front.pid)
        }

        let (selectedText, axText, axTitle) = extractAccessibility(
            pid: front.pid,
            bundleId: front.bundleId,
            frontWindowTitle: front.windowTitle,
            maxChars: axMaxChars)
        let resolvedTitle = front.windowTitle ?? axTitle
        if isSensitiveApp(bundleId: front.bundleId, windowTitle: front.windowTitle)
            || isSensitiveApp(bundleId: front.bundleId, windowTitle: resolvedTitle)
        {
            return CapturedContextMetadata(
                appName: front.appName,
                bundleId: front.bundleId,
                windowTitle: nil,
                url: nil,
                selectedText: nil,
                axText: nil,
                redacted: true,
                permissions: perms,
                windowId: front.windowId,
                pid: front.pid)
        }
        let url = extractBrowserUrl(bundleId: front.bundleId)

        return CapturedContextMetadata(
            appName: front.appName,
            bundleId: front.bundleId,
            windowTitle: resolvedTitle,
            url: url,
            selectedText: selectedText,
            axText: axText,
            redacted: false,
            permissions: perms,
            windowId: front.windowId,
            pid: front.pid)
    }

    static func extractAccessibility(
        pid: pid_t,
        bundleId: String? = nil,
        frontWindowTitle: String? = nil,
        maxChars: Int = 10_000
    ) -> (
        selectedText: String?, axText: String?, windowTitle: String?
    ) {
        guard AXIsProcessTrusted() else {
            return (nil, nil, nil)
        }

        let appEl = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(appEl, 0.5)

        var windowTitle: String?
        let focusedWindow =
            axElementAttr(appEl, kAXFocusedWindowAttribute as CFString)
            ?? axElementAttr(appEl, kAXMainWindowAttribute as CFString)
        if let focusedWindow,
            let title = axStringAttr(focusedWindow, kAXTitleAttribute as CFString)?
                .trimmingCharacters(in: .whitespacesAndNewlines),
            !title.isEmpty
        {
            windowTitle = title
        }

        // Check window title before enabling Chromium AXManualAccessibility or walking the AX tree.
        if isSensitiveApp(bundleId: bundleId, windowTitle: frontWindowTitle)
            || isSensitiveApp(bundleId: bundleId, windowTitle: windowTitle)
        {
            return (nil, nil, nil)
        }

        var selectedText: String?
        if let focused = axElementAttr(appEl, kAXFocusedUIElementAttribute as CFString) {
            if !isSecureElement(focused),
                let rawSel = axStringAttr(focused, kAXSelectedTextAttribute as CFString)
            {
                let trimmed = rawSel.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty {
                    selectedText = String(trimmed.prefix(4_000))
                }
            }
        }

        var axText: String?
        if let focusedWindow {
            var priorManualAx: CFTypeRef?
            let hadPrior = AXUIElementCopyAttributeValue(
                appEl, "AXManualAccessibility" as CFString, &priorManualAx) == .success
            let wasAlreadyManual = (priorManualAx as? Bool) == true
            // Temporarily unlock Chromium/Electron accessibility trees, then restore.
            let enabledManualAx = !wasAlreadyManual
                && AXUIElementSetAttributeValue(
                    appEl, "AXManualAccessibility" as CFString, kCFBooleanTrue) == .success
            defer {
                if enabledManualAx, !hadPrior || !wasAlreadyManual {
                    AXUIElementSetAttributeValue(
                        appEl, "AXManualAccessibility" as CFString, kCFBooleanFalse)
                }
            }

            var lines: [String] = []
            var totalChars = 0
            var visited = 0
            let maxNodes = 400
            let maxDepth = 15

            var queue: [(el: AXUIElement, depth: Int)] = [(focusedWindow, 0)]
            var head = 0

            while head < queue.count, visited < maxNodes, totalChars < maxChars {
                let current = queue[head]
                head += 1
                visited += 1
                AXUIElementSetMessagingTimeout(current.el, 0.3)

                if isSecureElement(current.el) {
                    continue
                }
                let role = axStringAttr(current.el, kAXRoleAttribute as CFString) ?? ""

                if textRoles.contains(role) {
                    let candidates = [
                        axStringAttr(current.el, kAXValueAttribute as CFString),
                        axStringAttr(current.el, kAXTitleAttribute as CFString),
                        axStringAttr(current.el, kAXDescriptionAttribute as CFString),
                    ]
                    for raw in candidates {
                        guard let raw else { continue }
                        let cleaned = raw
                            .replacingOccurrences(of: "\r\n", with: "\n")
                            .trimmingCharacters(in: .whitespacesAndNewlines)
                        guard !cleaned.isEmpty else { continue }
                        if lines.last == cleaned { continue }
                        let remaining = maxChars - totalChars
                        if remaining <= 0 { break }
                        let slice =
                            cleaned.count > remaining ? String(cleaned.prefix(remaining)) : cleaned
                        lines.append(slice)
                        totalChars += slice.count + 1
                    }
                }

                if current.depth < maxDepth {
                    let children =
                        axChildrenAttr(current.el, kAXChildrenAttribute as CFString)
                        ?? axChildrenAttr(current.el, kAXVisibleChildrenAttribute as CFString)
                    if let children {
                        for child in children.prefix(80) {
                            queue.append((child, current.depth + 1))
                        }
                    }
                }
            }

            if !lines.isEmpty {
                axText = lines.joined(separator: "\n")
            }
        }

        return (selectedText, axText, windowTitle)
    }

    static func extractBrowserUrl(bundleId: String?) -> String? {
        guard let bundleId else { return nil }
        let scriptSource: String?
        switch bundleId {
        case "com.apple.Safari":
            scriptSource =
                "tell application id \"com.apple.Safari\" to get URL of current tab of front window"
        case "com.google.Chrome":
            scriptSource =
                "tell application id \"com.google.Chrome\" to get URL of active tab of front window"
        case "company.thebrowser.Browser":
            scriptSource =
                "tell application id \"company.thebrowser.Browser\" to get URL of active tab of front window"
        case "com.brave.Browser":
            scriptSource =
                "tell application id \"com.brave.Browser\" to get URL of active tab of front window"
        case "com.microsoft.edgemac":
            scriptSource =
                "tell application id \"com.microsoft.edgemac\" to get URL of active tab of front window"
        default:
            scriptSource = nil
        }

        guard let source = scriptSource else { return nil }
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
        proc.arguments = ["-e", source]
        let outPipe = Pipe()
        proc.standardOutput = outPipe
        proc.standardError = FileHandle.nullDevice

        let done = DispatchSemaphore(value: 0)
        proc.terminationHandler = { _ in done.signal() }
        do {
            try proc.run()
        } catch {
            return nil
        }

        if done.wait(timeout: .now() + 0.8) == .timedOut {
            proc.terminate()
            return nil
        }
        guard proc.terminationStatus == 0 else { return nil }
        let data = outPipe.fileHandleForReading.readDataToEndOfFile()
        guard
            let url = String(data: data, encoding: .utf8)?
                .trimmingCharacters(in: .whitespacesAndNewlines),
            !url.isEmpty
        else {
            return nil
        }
        return url
    }

    private static func isSecureElement(_ el: AXUIElement) -> Bool {
        if axStringAttr(el, kAXRoleAttribute as CFString) == "AXSecureTextField" {
            return true
        }
        if axStringAttr(el, kAXSubroleAttribute as CFString) == "AXSecureTextField" {
            return true
        }
        return false
    }

    static func captureWindowScreenshot(
        pid: pid_t,
        windowId: CGWindowID?,
        outPath: String,
        maxDimension: Int = 1568,
        quality: CGFloat = 0.75
    ) -> (width: Int, height: Int)? {
        guard CGPreflightScreenCaptureAccess() else {
            return nil
        }

        let contentBox = ResultBox<SCShareableContent?>(nil)
        let contentSem = DispatchSemaphore(value: 0)
        SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: true) {
            content, _ in
            contentBox.set(content)
            contentSem.signal()
        }
        _ = contentSem.wait(timeout: .now() + 3.0)

        guard let content = contentBox.get() else {
            return nil
        }

        let targetWindow: SCWindow?
        if let windowId, let exact = content.windows.first(where: { $0.windowID == windowId }) {
            targetWindow = exact
        } else {
            targetWindow =
                content.windows
                .filter {
                    $0.owningApplication?.processID == pid
                        && $0.windowLayer == 0
                        && $0.frame.width >= 40
                        && $0.frame.height >= 40
                }
                .max { ($0.frame.width * $0.frame.height) < ($1.frame.width * $1.frame.height) }
        }

        guard let window = targetWindow else {
            return nil
        }

        if #available(macOS 14.0, *) {
            let filter = SCContentFilter(desktopIndependentWindow: window)
            let config = SCStreamConfiguration()
            let srcW = max(Int(window.frame.width.rounded()), 1)
            let srcH = max(Int(window.frame.height.rounded()), 1)
            let scale = min(1.0, Double(maxDimension) / Double(max(srcW, srcH)))
            config.width = max(Int((Double(srcW) * scale).rounded()), 1)
            config.height = max(Int((Double(srcH) * scale).rounded()), 1)
            config.showsCursor = false

            let imageBox = ResultBox<CGImage?>(nil)
            let imageSem = DispatchSemaphore(value: 0)
            SCScreenshotManager.captureImage(contentFilter: filter, configuration: config) {
                image, _ in
                imageBox.set(image)
                imageSem.signal()
            }
            _ = imageSem.wait(timeout: .now() + 3.0)

            if let cgImage = imageBox.get() {
                return writeCGImageAsJpeg(
                    cgImage, to: outPath, maxDimension: maxDimension, quality: quality)
            }
        }

        if let cgImage = CGWindowListCreateImage(
            .null,
            .optionIncludingWindow,
            window.windowID,
            [.boundsIgnoreFraming, .bestResolution]
        ) {
            return writeCGImageAsJpeg(
                cgImage, to: outPath, maxDimension: maxDimension, quality: quality)
        }

        return nil
    }

    static func writeCGImageAsJpeg(
        _ image: CGImage,
        to outPath: String,
        maxDimension: Int = 1568,
        quality: CGFloat = 0.75
    ) -> (width: Int, height: Int)? {
        let origW = image.width
        let origH = image.height
        guard origW > 0, origH > 0 else { return nil }

        let targetImage: CGImage
        let outW: Int
        let outH: Int

        let longest = max(origW, origH)
        if longest > maxDimension {
            let ratio = Double(maxDimension) / Double(longest)
            outW = max(Int((Double(origW) * ratio).rounded()), 1)
            outH = max(Int((Double(origH) * ratio).rounded()), 1)
            let colorSpace = CGColorSpaceCreateDeviceRGB()
            guard
                let ctx = CGContext(
                    data: nil,
                    width: outW,
                    height: outH,
                    bitsPerComponent: 8,
                    bytesPerRow: 0,
                    space: colorSpace,
                    bitmapInfo: CGImageAlphaInfo.noneSkipFirst.rawValue
                        | CGBitmapInfo.byteOrder32Little.rawValue
                )
            else {
                return nil
            }
            ctx.interpolationQuality = .high
            ctx.draw(image, in: CGRect(x: 0, y: 0, width: outW, height: outH))
            guard let scaled = ctx.makeImage() else { return nil }
            targetImage = scaled
        } else {
            outW = origW
            outH = origH
            targetImage = image
        }

        let url = URL(fileURLWithPath: outPath)
        try? FileManager.default.createDirectory(
            at: url.deletingLastPathComponent(), withIntermediateDirectories: true)

        guard
            let dest = CGImageDestinationCreateWithURL(
                url as CFURL, UTType.jpeg.identifier as CFString, 1, nil)
        else {
            return nil
        }
        let props = [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary
        CGImageDestinationAddImage(dest, targetImage, props)
        guard CGImageDestinationFinalize(dest) else {
            return nil
        }

        return (outW, outH)
    }

    static func runSnapshot(outPath: String?) -> Never {
        let meta = captureMetadata(axMaxChars: 10_000)
        var savedPath: String?
        var width: Int?
        var height: Int?

        if !meta.redacted, let outPath, !outPath.isEmpty, let pid = meta.pid {
            if let dims = captureWindowScreenshot(
                pid: pid,
                windowId: meta.windowId,
                outPath: outPath,
                maxDimension: 1568,
                quality: 0.75
            ) {
                savedPath = outPath
                width = dims.width
                height = dims.height
            }
        }

        EventEmitter.snapshot(
            capturedAtMs: Int64(Date().timeIntervalSince1970 * 1000),
            appName: meta.appName,
            bundleId: meta.bundleId,
            windowTitle: meta.windowTitle,
            url: meta.url,
            selectedText: meta.selectedText,
            axText: meta.axText,
            screenshotPath: savedPath,
            width: width,
            height: height,
            redacted: meta.redacted,
            screenPermission: meta.permissions.screen,
            accessibilityPermission: meta.permissions.accessibility)
        fflush(stdout)
        exit(0)
    }

    // MARK: - AX helpers

    private static func axElementAttr(_ el: AXUIElement, _ attr: CFString) -> AXUIElement? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(el, attr, &value) == .success,
            let ref = value,
            CFGetTypeID(ref) == AXUIElementGetTypeID()
        else {
            return nil
        }
        let child = (ref as! AXUIElement)
        AXUIElementSetMessagingTimeout(child, 0.3)
        return child
    }

    private static func axStringAttr(_ el: AXUIElement, _ attr: CFString) -> String? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(el, attr, &value) == .success else {
            return nil
        }
        return value as? String
    }

    private static func axChildrenAttr(_ el: AXUIElement, _ attr: CFString) -> [AXUIElement]? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(el, attr, &value) == .success else {
            return nil
        }
        return value as? [AXUIElement]
    }
}
