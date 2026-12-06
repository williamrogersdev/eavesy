import Foundation

/// What the app, its share extension and its intents share: the App Group's
/// container (the outbox) and Keychain access group (the device token).
public enum AppGroup {
    public static let identifier = "group.com.eavesy.mobile"
    /// The background upload session the app owns. The share extension uses
    /// its own, named with `extensionSessionPrefix`, since two processes can't
    /// hold one session at once.
    public static let uploadSession = "com.eavesy.mobile.uploads"
    public static let extensionSessionPrefix = "com.eavesy.mobile.uploads.share."

    /// The shared container, or nil where the build has no App Group (an
    /// unsigned build on some systems).
    public static var container: URL? {
        FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: identifier)
    }

    /// The outbox every process writes to.
    public static var outbox: URL? {
        container?.appendingPathComponent("Outbox", isDirectory: true)
    }

    /// The device token's slot, in the shared Keychain group.
    public static func credentials(account: String = "device-token") -> Credentials {
        Credentials(account: account, accessGroup: identifier)
    }

    private static let changed = "com.eavesy.mobile.outbox-changed" as CFString

    /// Tells the other processes that the outbox changed (the extension saved something).
    public static func announceOutboxChange() {
        CFNotificationCenterPostNotification(CFNotificationCenterGetDarwinNotifyCenter(), CFNotificationName(changed), nil, nil, true)
    }

    /// Calls `handler` whenever another process announces a change. Once per process.
    public static func observeOutboxChanges(_ handler: @escaping @Sendable () -> Void) {
        OutboxListener.shared.handler = handler
        CFNotificationCenterAddObserver(CFNotificationCenterGetDarwinNotifyCenter(), nil, { _, _, _, _, _ in
            OutboxListener.shared.handler?()
        }, changed, nil, .deliverImmediately)
    }
}

/// Where the Darwin notification's C callback, which can't capture, finds the handler.
private final class OutboxListener: @unchecked Sendable {
    static let shared = OutboxListener()
    private let lock = NSLock()
    private var stored: (@Sendable () -> Void)?
    var handler: (@Sendable () -> Void)? {
        get { lock.withLock { stored } }
        set { lock.withLock { stored = newValue } }
    }
}

/// Moves the outbox from where builds before the App Group kept it (the app's
/// own Application Support) into the shared container, one capture at a time.
///
/// A capture is copied whole into a staging folder beside its destination,
/// renamed into place (atomic on one volume), and only then removed from the
/// old place. A failure at any step leaves the old copy where it was and the
/// next launch tries again; a crash between the rename and the removal leaves
/// two complete copies, and the next run keeps the new one.
public enum OutboxMigration {
    public struct Report: Equatable, Sendable {
        public var moved: [UUID] = []
        /// Still in the old place, to try again next launch.
        public var left: [UUID] = []
        /// The old place is gone: nothing more to do, ever.
        public var finished: Bool { left.isEmpty }
    }

    /// `copy` stands in for `FileManager.copyItem` so tests can make it fail.
    public static func run(
        from old: URL,
        to new: URL,
        copy: (URL, URL) throws -> Void = { try FileManager.default.copyItem(at: $0, to: $1) }
    ) -> Report {
        var report = Report()
        let files = FileManager.default
        guard old.standardizedFileURL != new.standardizedFileURL,
              let folders = try? files.contentsOfDirectory(at: old, includingPropertiesForKeys: nil) else { return report }
        try? files.createDirectory(at: new, withIntermediateDirectories: true)
        let staging = new.appendingPathComponent(".staging", isDirectory: true)
        for folder in folders {
            // Only capture folders; anything else (a stray file) stays for a person to look at.
            guard let id = UUID(uuidString: folder.lastPathComponent) else { continue }
            let destination = new.appendingPathComponent(folder.lastPathComponent, isDirectory: true)
            do {
                if !files.fileExists(atPath: destination.appendingPathComponent("item.json").path) {
                    try files.createDirectory(at: staging, withIntermediateDirectories: true)
                    let staged = staging.appendingPathComponent(folder.lastPathComponent, isDirectory: true)
                    try? files.removeItem(at: staged)
                    try copy(folder, staged)
                    // Never move a copy that is missing its record: the old one is the capture.
                    guard files.fileExists(atPath: staged.appendingPathComponent("item.json").path) else {
                        try? files.removeItem(at: staged)
                        throw CocoaError(.fileReadCorruptFile)
                    }
                    try? files.removeItem(at: destination)
                    try files.moveItem(at: staged, to: destination)
                }
                try files.removeItem(at: folder)
                report.moved.append(id)
            } catch {
                report.left.append(id)
            }
        }
        try? files.removeItem(at: staging)
        if report.left.isEmpty, ((try? files.contentsOfDirectory(atPath: old.path)) ?? []).isEmpty {
            try? files.removeItem(at: old)
        }
        return report
    }
}
