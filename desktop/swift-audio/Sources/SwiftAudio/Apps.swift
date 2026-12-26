import AppKit
import CoreServices
import CryptoKit
import Foundation

// Fast macOS application discovery, Spotlight usage metadata, running state,
// and Retina PNG icon caching for Eavesy's Spotlight launcher and local MCP
// server.
//
//   SwiftAudio --apps [--icon-dir <abs dir>]
//   SwiftAudio --running-apps
//
// Outputs one JSON payload to stdout and exits 0.

struct DiscoveredApp: Encodable {
    let name: String
    let path: String
    let bundleId: String?
    let category: String?
    let iconPath: String?
    let isRunning: Bool
    let isActive: Bool
    let pid: Int32?
    let lastUsedMs: Int64?
    let useCount: Int64?
}

struct RunningAppInfo: Encodable {
    let path: String?
    let bundleId: String?
    let name: String?
    let pid: Int32
    let isActive: Bool
}

enum Apps {
    static func runListApps(iconDir: String?) -> Never {
        let iconDirectory: URL? = iconDir.map { URL(fileURLWithPath: $0, isDirectory: true) }
        if let dir = iconDirectory {
            try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        }

        let running = NSWorkspace.shared.runningApplications.filter {
            $0.activationPolicy == .regular
        }
        var runningByPath: [String: NSRunningApplication] = [:]
        var runningByBundleId: [String: NSRunningApplication] = [:]
        for app in running {
            if let path = app.bundleURL?.standardizedFileURL.path {
                runningByPath[path] = app
            }
            if let bid = app.bundleIdentifier {
                runningByBundleId[bid] = app
            }
        }

        let fm = FileManager.default
        let homeApps = fm.homeDirectoryForCurrentUser.appendingPathComponent("Applications")
        let searchRoots: [URL] = [
            URL(fileURLWithPath: "/Applications", isDirectory: true),
            URL(fileURLWithPath: "/System/Applications", isDirectory: true),
            URL(fileURLWithPath: "/System/Applications/Utilities", isDirectory: true),
            homeApps,
            URL(fileURLWithPath: "/System/Library/CoreServices/Applications", isDirectory: true),
        ]

        var appURLs: [URL] = []
        var seenPaths = Set<String>()

        func addBundle(_ url: URL) {
            let resolved = url.resolvingSymlinksInPath().standardizedFileURL
            let path = resolved.path
            guard path.hasSuffix(".app"), !seenPaths.contains(path) else { return }
            // Skip nested helpers or clearly non-user system wrappers
            if path.contains("/Contents/") { return }
            seenPaths.insert(path)
            appURLs.append(resolved)
        }

        for root in searchRoots {
            scanDirectory(root, depth: 0, maxDepth: 2, fm: fm, onApp: addBundle)
        }

        // Finder lives in CoreServices, outside /System/Applications. Safari's place in
        // /Applications is a link macOS marks as hidden, which the scan passes over.
        for path in ["/System/Library/CoreServices/Finder.app", "/Applications/Safari.app"]
        where fm.fileExists(atPath: path) {
            addBundle(URL(fileURLWithPath: path))
        }

        // Also include any currently running GUI app even if it lives in an
        // unusual directory (e.g. Downloads, ~/Developer, /opt/homebrew).
        for app in running {
            if let url = app.bundleURL {
                addBundle(url)
            }
        }

        var results: [DiscoveredApp] = []
        results.reserveCapacity(appURLs.count)

        for url in appURLs {
            let path = url.path
            let bundle = Bundle(url: url)
            let bundleId = bundle?.bundleIdentifier
            let info = bundle?.infoDictionary

            let displayName = cleanDisplayName(
                fm: fm,
                url: url,
                info: info
            )

            // Skip agent-only / background-only apps unless they are Finder or running as regular GUI.
            let isBackgroundOnly = (info?["LSBackgroundOnly"] as? Bool == true)
                || (info?["LSUIElement"] as? Bool == true)
            let runningMatch = runningByPath[path] ?? (bundleId.flatMap { runningByBundleId[$0] })
            if isBackgroundOnly && runningMatch == nil && bundleId != "com.apple.finder" && bundleId != "com.eavesy.desktop" {
                continue
            }

            let category = info?["LSApplicationCategoryType"] as? String
            let (lastUsedMs, useCount) = spotlightUsageMetadata(url: url)

            var iconPath: String? = nil
            if let dir = iconDirectory {
                iconPath = ensureCachedIcon(appURL: url, iconDir: dir, fm: fm)
            }

            results.append(
                DiscoveredApp(
                    name: displayName,
                    path: path,
                    bundleId: bundleId,
                    category: category,
                    iconPath: iconPath,
                    isRunning: runningMatch != nil,
                    isActive: runningMatch?.isActive ?? false,
                    pid: runningMatch?.processIdentifier,
                    lastUsedMs: lastUsedMs,
                    useCount: useCount
                )
            )
        }

        results.sort { lhs, rhs in
            lhs.name.localizedCaseInsensitiveCompare(rhs.name) == .orderedAscending
        }

        writeJSONAndExit(results)
    }

    static func runRunningApps() -> Never {
        let running = NSWorkspace.shared.runningApplications
            .filter { $0.activationPolicy == .regular }
            .map { app in
                RunningAppInfo(
                    path: app.bundleURL?.resolvingSymlinksInPath().standardizedFileURL.path,
                    bundleId: app.bundleIdentifier,
                    name: app.localizedName,
                    pid: app.processIdentifier,
                    isActive: app.isActive
                )
            }
        writeJSONAndExit(running)
    }

    private static func scanDirectory(
        _ dir: URL,
        depth: Int,
        maxDepth: Int,
        fm: FileManager,
        onApp: (URL) -> Void
    ) {
        guard depth <= maxDepth else { return }
        guard let entries = try? fm.contentsOfDirectory(
            at: dir,
            includingPropertiesForKeys: [.isDirectoryKey, .isSymbolicLinkKey],
            options: [.skipsHiddenFiles]
        ) else {
            return
        }
        for entry in entries {
            let name = entry.lastPathComponent
            if name.hasSuffix(".app") {
                onApp(entry)
                continue
            }
            if depth < maxDepth {
                let values = try? entry.resourceValues(forKeys: [.isDirectoryKey])
                if values?.isDirectory == true {
                    scanDirectory(entry, depth: depth + 1, maxDepth: maxDepth, fm: fm, onApp: onApp)
                }
            }
        }
    }

    private static func cleanDisplayName(
        fm: FileManager,
        url: URL,
        info: [String: Any]?
    ) -> String {
        let raw = fm.displayName(atPath: url.path)
        let stripped = raw.hasSuffix(".app") ? String(raw.dropLast(4)) : raw
        if !stripped.isEmpty {
            return stripped
        }
        if let dn = info?["CFBundleDisplayName"] as? String, !dn.isEmpty {
            return dn
        }
        if let bn = info?["CFBundleName"] as? String, !bn.isEmpty {
            return bn
        }
        return url.deletingPathExtension().lastPathComponent
    }

    /// Reads macOS Spotlight's own usage counters (`kMDItemLastUsedDate` and
    /// `kMDItemUseCount`) for an app bundle. Requires no TCC permissions and
    /// gives instant day-1 recency & popularity signals even for apps previously
    /// launched via Raycast, Spotlight, or the Dock.
    private static func spotlightUsageMetadata(url: URL) -> (Int64?, Int64?) {
        guard let item = MDItemCreateWithURL(kCFAllocatorDefault, url as CFURL) else {
            return (nil, nil)
        }
        var lastUsedMs: Int64? = nil
        if let date = MDItemCopyAttribute(item, kMDItemLastUsedDate) as? Date {
            lastUsedMs = Int64(date.timeIntervalSince1970 * 1000.0)
        }
        var useCount: Int64? = nil
        if let count = MDItemCopyAttribute(item, "kMDItemUseCount" as CFString) as? NSNumber {
            useCount = count.int64Value
        }
        return (lastUsedMs, useCount)
    }

    private static func ensureCachedIcon(
        appURL: URL,
        iconDir: URL,
        fm: FileManager
    ) -> String? {
        let mtime = (try? fm.attributesOfItem(atPath: appURL.path)[.modificationDate] as? Date)?
            .timeIntervalSince1970 ?? 0
        let cacheInput = "\(appURL.path)|\(Int64(mtime))"
        let digest = SHA256.hash(data: Data(cacheInput.utf8))
        let hex = digest.prefix(12).map { String(format: "%02x", $0) }.joined()
        let outURL = iconDir.appendingPathComponent("\(hex).png")
        if fm.fileExists(atPath: outURL.path) {
            return outURL.path
        }

        let icon = NSWorkspace.shared.icon(forFile: appURL.path)
        let size = NSSize(width: 64, height: 64)
        guard let rep = NSBitmapImageRep(
            bitmapDataPlanes: nil,
            pixelsWide: 64,
            pixelsHigh: 64,
            bitsPerSample: 8,
            samplesPerPixel: 4,
            hasAlpha: true,
            isPlanar: false,
            colorSpaceName: .deviceRGB,
            bytesPerRow: 0,
            bitsPerPixel: 0
        ) else {
            return nil
        }
        rep.size = size
        NSGraphicsContext.saveGraphicsState()
        if let ctx = NSGraphicsContext(bitmapImageRep: rep) {
            NSGraphicsContext.current = ctx
            ctx.imageInterpolation = .high
            icon.draw(
                in: NSRect(origin: .zero, size: size),
                from: .zero,
                operation: .copy,
                fraction: 1.0
            )
        }
        NSGraphicsContext.restoreGraphicsState()

        guard let png = rep.representation(using: .png, properties: [:]) else {
            return nil
        }
        do {
            try png.write(to: outURL, options: .atomic)
            return outURL.path
        } catch {
            return nil
        }
    }

    private static func writeJSONAndExit<T: Encodable>(_ value: T) -> Never {
        let encoder = JSONEncoder()
        if let data = try? encoder.encode(value),
           let str = String(data: data, encoding: .utf8) {
            print(str)
            fflush(stdout)
            exit(0)
        }
        print("[]")
        fflush(stdout)
        exit(0)
    }
}
