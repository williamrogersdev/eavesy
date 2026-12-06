import EavesyKit
import Foundation
import os
import UIKit

/// What has to exist whether or not a screen does: the outbox, the device
/// token, and the background session that carries uploads. iOS can launch the
/// app with no window at all to hand it finished transfers, so this is made
/// from the app delegate, before SwiftUI, and the model borrows it.
@MainActor
final class Uploads {
    static let shared = Uploads()

    let store: OutboxStore
    let base: URL
    let credentials: Credentials
    let pendingRevoke: Credentials
    let tokenBox: TokenBox
    let api: EavesyAPI
    let engine: SyncEngine
    let transport: BackgroundTransport
    /// The outbox has been moved (as far as it can be this launch) and read.
    private(set) var boot: Task<Void, Never>!
    /// Asks the model to send what is waiting; set once it exists.
    var onChange: (() -> Void)?
    /// Sessions the share extension started, reopened to hear how they ended.
    private var extensionSessions: [String: BackgroundTransport] = [:]
    nonisolated private static let log = Logger(subsystem: "com.eavesy.mobile", category: "uploads")

    private init() {
        let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        let ownOutbox = support.appendingPathComponent("Outbox", isDirectory: true)
        let shared = AppGroup.outbox
        // The outbox is this phone's copy of what it captured; never start without it.
        // Where the build has no App Group, it stays in the app's own container.
        store = try! OutboxStore(root: shared ?? ownOutbox, loadNow: false)

        credentials = AppGroup.credentials()
        pendingRevoke = AppGroup.credentials(account: "pending-revoke")
        // From the app's own Keychain item to the group's, so the share
        // extension can sign uploads. A failed move keeps the old one, which
        // is still read, and is tried again next launch.
        if !credentials.migrate() || !pendingRevoke.migrate() { Self.log.error("device token not moved to the shared Keychain group yet") }
        base = Self.apiBase(signedInTo: credentials.current()?.base)
        #if DEBUG
        // Local development has no Clerk to sign in with: `-deviceToken <token>` signs a debug build in.
        if let injected = UserDefaults.standard.string(forKey: "deviceToken") { credentials.save(token: injected, for: base) }
        #endif
        let box = TokenBox(credentials.token(for: base))
        tokenBox = box

        let store = store
        transport = BackgroundTransport(identifier: AppGroup.uploadSession) { finished in
            // An upload that ended while the app was away: write it down so it isn't sent again.
            let recorded = SyncEngine.record(finished, in: store)
            Self.log.notice("background upload finished while away: \(String(describing: finished.transfer), privacy: .public) \(finished.status) recorded=\(recorded)")
            if recorded { Task { @MainActor in Uploads.shared.onChange?() } }
        }
        api = EavesyAPI(base: base, transport: transport) { box.value }
        engine = SyncEngine(store: store, api: api)

        boot = Task { [store] in
            await Task.detached(priority: .userInitiated) {
                if let shared, shared != ownOutbox {
                    let report = OutboxMigration.run(from: ownOutbox, to: shared)
                    if !report.finished { Self.log.error("\(report.left.count) captures not moved to the App Group yet") }
                }
                store.load()
            }.value
            Self.log.notice("outbox ready: \(store.items.count) items")
        }
        // The share extension saved something: read it in and send it.
        AppGroup.observeOutboxChanges {
            Task { @MainActor in
                await Uploads.shared.boot.value
                await Task.detached { store.load() }.value
                Uploads.shared.onChange?()
            }
        }
    }

    /// eavesy.com, or the server a debug build was pointed at (`-apiBase http://localhost:4173`).
    /// A debug build that iOS relaunches in the background gets no arguments,
    /// so it keeps to the server its token came from.
    private static func apiBase(signedInTo stored: URL?) -> URL {
        #if DEBUG
        if let override = UserDefaults.standard.string(forKey: "apiBase"), let url = URL(string: override) { return url }
        if let stored { return stored }
        #endif
        return URL(string: "https://eavesy.com")!
    }

    /// Starts sending what is waiting: through the model when there is one
    /// (it also refreshes the list), straight to the engine when the app was
    /// launched with no window (a shortcut). Uploads go to the background
    /// session, so they finish even if iOS suspends the app right after.
    func sendSoon() {
        if let onChange { return onChange() }
        guard tokenBox.value != nil else { return }
        let engine = engine
        Task {
            await boot.value
            await engine.drain()
        }
    }

    /// iOS woke the app for a background session's finished transfers.
    /// The session is reopened (its delegate records each result in the
    /// outbox), then the engine takes the next steps, which start more
    /// background uploads, and iOS is told it may suspend the app again.
    func handleEvents(for identifier: String, completion: @escaping () -> Void) {
        Self.log.notice("woken for background session \(identifier, privacy: .public)")
        let transport: BackgroundTransport
        if identifier == AppGroup.uploadSession {
            transport = self.transport
        } else if identifier.hasPrefix(AppGroup.extensionSessionPrefix) {
            let store = store
            transport = extensionSessions[identifier] ?? BackgroundTransport(identifier: identifier) { finished in
                if SyncEngine.record(finished, in: store) { Task { @MainActor in Uploads.shared.onChange?() } }
            }
            extensionSessions[identifier] = transport
        } else {
            return completion()
        }
        let done = UncheckedBox(completion)
        transport.whenEventsDelivered {
            Task { @MainActor in
                if identifier != AppGroup.uploadSession {
                    Uploads.shared.extensionSessions.removeValue(forKey: identifier)?.finishAndRelease()
                }
                await Uploads.shared.continueInBackground()
                done.value()
            }
        }
    }

    /// Runs the engine for the time iOS gives a woken app. A pass that ends
    /// up waiting on a new background upload is left waiting: iOS wakes the
    /// app again when that one finishes.
    private func continueInBackground() async {
        await boot.value
        guard tokenBox.value != nil else { return }
        Self.log.notice("sending in the background")
        let engine = engine
        let background = BackgroundTask()
        background.id = UIApplication.shared.beginBackgroundTask { MainActor.assumeIsolated { background.end() } }
        defer { background.end() }
        await withTaskGroup(of: Void.self) { group in
            group.addTask {
                // Folds into a pass already running, then waits for it.
                await engine.drain()
                await engine.idle()
            }
            group.addTask { try? await Task.sleep(for: .seconds(20)) }
            await group.next()
            group.cancelAll()
        }
    }
}

/// Carries a non-Sendable completion handler into a `@Sendable` closure.
/// It is only ever called on the main actor.
private final class UncheckedBox<T>: @unchecked Sendable {
    let value: T
    init(_ value: T) { self.value = value }
}
