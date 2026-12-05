import EavesyKit
import Network
import Observation
import SwiftUI
import UIKit

/// One thing the app can be asked to do the moment it opens.
enum QuickAction: String, Sendable {
    case record, note, photo, screenshot
}

/// Where a quick action waits between the system handing it over (a Home
/// Screen shortcut, the Action button, a link) and the app being ready for it.
@MainActor
final class QuickActions {
    static let shared = QuickActions()
    var handler: ((QuickAction) -> Void)?
    private var waiting: QuickAction?

    func run(_ action: QuickAction) {
        if let handler { handler(action) } else { waiting = action }
    }

    func attach(_ handler: @escaping (QuickAction) -> Void) {
        self.handler = handler
        if let waiting {
            self.waiting = nil
            handler(waiting)
        }
    }
}

/// A row in the library: something on this phone, or something from the account.
enum LibraryEntry: Identifiable {
    case local(OutboxItem)
    case session(RemoteSession)
    case capture(RemoteCapture)

    var id: String {
        switch self {
        case .local(let item): "local-\(item.id.uuidString)"
        case .session(let session): "session-\(session.id)"
        case .capture(let capture): "capture-\(capture.id)"
        }
    }

    var date: Date {
        switch self {
        case .local(let item): item.createdAt
        case .session(let session): Date(timeIntervalSince1970: session.startedAt / 1_000)
        case .capture(let capture): Date(timeIntervalSince1970: capture.createdAt / 1_000)
        }
    }
}

@MainActor
@Observable
final class AppModel {
    enum SignIn: Equatable {
        case idle
        case starting
        case waiting(URL)
        case failed(String)
    }

    let store: OutboxStore
    let base: URL
    let api: EavesyAPI
    private let engine: SyncEngine
    private let credentials = Credentials()
    private let tokenBox: TokenBox
    private let deviceId: UUID
    private let cacheURL: URL

    private(set) var items: [OutboxItem] = []
    /// What was kept on this phone has been read from disk. Until then the
    /// list is not empty, only not yet known.
    private(set) var loaded = false
    private var boot: Task<Void, Never>?
    private(set) var remoteSessions: [RemoteSession] = []
    private(set) var remoteCaptures: [RemoteCapture] = []
    private(set) var signedIn = false
    private(set) var account: Account?
    var signIn = SignIn.idle

    // Recording
    private var recorder: Recorder?
    private let pendingRevoke = Credentials(account: "pending-revoke")
    private var revoking = false
    private var revokeFailures = 0
    private var revokeRetryAt = Date.distantPast
    private var startingRecording = false
    private var importing = false
    private(set) var recordingSince: Date?
    private(set) var level = 0.0
    var isRecording: Bool { recorder != nil }

    // What the capture screen should present next.
    var composingNote = false
    var takingPhoto = false
    var pickingScreenshot = false
    var notice: String?

    private var wake: Task<Void, Never>?
    private var pairing: Task<Void, Never>?
    private var live: Task<Void, Never>?
    private let path = NWPathMonitor()

    init() {
        let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        // The outbox is this phone's copy of what it captured; never start without it.
        // Its files are read after the first screen is up: see `boot`.
        store = try! OutboxStore(root: support.appendingPathComponent("Outbox", isDirectory: true), loadNow: false)
        cacheURL = support.appendingPathComponent("library.json")
        base = Self.apiBase()

        let defaults = UserDefaults.standard
        if let saved = defaults.string(forKey: "deviceId").flatMap(UUID.init(uuidString:)) {
            deviceId = saved
        } else {
            deviceId = UUID()
            defaults.set(deviceId.uuidString, forKey: "deviceId")
        }

        #if DEBUG
        // Local development has no Clerk to sign in with: `-deviceToken <token>` signs a debug build in.
        if let injected = UserDefaults.standard.string(forKey: "deviceToken") { credentials.save(token: injected, for: base) }
        #endif
        let box = TokenBox(credentials.token(for: base))
        tokenBox = box
        let api = EavesyAPI(base: base) { box.value }
        self.api = api
        engine = SyncEngine(store: store, api: api)
        signedIn = box.value != nil

        store.observe { [weak self] in
            Task { @MainActor in self?.items = self?.store.items ?? [] }
        }
        path.pathUpdateHandler = { [weak self] update in
            guard update.status == .satisfied else { return }
            Task { @MainActor in
                // Not before the outbox has been read: there would be nothing to send.
                await self?.boot?.value
                self?.revokePending()
                self?.sync()
            }
        }
        path.start(queue: .global(qos: .utility))
        QuickActions.shared.attach { [weak self] in self?.run($0) }

        // The first screen is drawn with nothing loaded. Reading the outbox and
        // the cached list happens off the main thread, and the list fills in.
        let wasSignedIn = signedIn
        boot = Task { [weak self, store, cacheURL] in
            let cache = await Task.detached(priority: .userInitiated) { () -> Cache? in
                store.load()
                guard wasSignedIn, let data = try? Data(contentsOf: cacheURL) else { return nil }
                return try? JSONDecoder().decode(Cache.self, from: data)
            }.value
            guard let self else { return }
            self.items = store.items
            // Signed out since: the cached list belongs to no one now.
            if let cache, self.signedIn, self.remoteSessions.isEmpty, self.remoteCaptures.isEmpty {
                self.remoteSessions = cache.sessions
                self.remoteCaptures = cache.captures
                if self.account == nil { self.account = cache.account }
            }
            self.loaded = true
            Launch.libraryReady()
        }
    }

    /// eavesy.com, or the server a debug build was pointed at (`-apiBase http://localhost:4173`).
    private static func apiBase() -> URL {
        #if DEBUG
        if let override = UserDefaults.standard.string(forKey: "apiBase"), let url = URL(string: override) { return url }
        #endif
        return URL(string: "https://eavesy.com")!
    }

    // MARK: Library

    /// Everything, newest first: this phone's captures, then the account's
    /// items that aren't already shown as one of them.
    var library: [LibraryEntry] {
        let localCaptureIds = Set(items.map { $0.id.uuidString.lowercased() })
        let localRemoteIds = Set(items.compactMap(\.remoteId))
        var entries = items.map(LibraryEntry.local)
        entries += remoteSessions.filter { !localRemoteIds.contains($0.id) }.map(LibraryEntry.session)
        entries += remoteCaptures
            .filter { !localRemoteIds.contains($0.id) && !localCaptureIds.contains($0.clientCaptureId?.lowercased() ?? "") }
            .map(LibraryEntry.capture)
        return entries.sorted { $0.date > $1.date }
    }

    var waitingToSync: Int { items.filter { $0.state == .pending }.count }

    func refresh() async {
        guard signedIn else { return }
        do {
            async let sessions = api.sessions()
            async let captures = api.captures()
            (remoteSessions, remoteCaptures) = try await (sessions, captures)
            saveCache()
            if account == nil { account = try? await api.account() }
        } catch APIError.unauthorized {
            tokenRejected()
        } catch {
            // Offline: the cached list stays on screen.
        }
    }

    private struct Cache: Codable, Sendable {
        var sessions: [RemoteSession]
        var captures: [RemoteCapture]
        var account: Account?
    }

    private func saveCache() {
        let cache = Cache(sessions: remoteSessions, captures: remoteCaptures, account: account)
        try? JSONEncoder().encode(cache).write(to: cacheURL, options: .atomic)
    }

    // MARK: Capture

    func run(_ action: QuickAction) {
        switch action {
        case .record: if !isRecording { Task { await startRecording() } }
        case .note: composingNote = true
        case .photo: takingPhoto = true
        case .screenshot: pickingScreenshot = true
        }
    }

    func startRecording() async {
        // Claimed before the first await, so two quick taps start one recording.
        guard recorder == nil, !startingRecording else { return }
        startingRecording = true
        defer { startingRecording = false }
        guard await Recorder.micAllowed() else {
            notice = Recorder.Failure.micDenied.localizedDescription
            return
        }
        do {
            let recorder = try Recorder(store: store)
            recorder.onLevel = { [weak self] in self?.level = $0 }
            recorder.onSegment = { [weak self] in self?.sync() }
            recorder.onInterrupted = { [weak self] in self?.stopRecording() }
            recorder.onWriteFailed = { [weak self] in self?.stopRecording(writeFailed: true) }
            do {
                try recorder.start()
            } catch {
                store.remove(recorder.id)
                throw error
            }
            self.recorder = recorder
            recordingSince = recorder.startedAt
            UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        } catch {
            notice = (error as? LocalizedError)?.errorDescription ?? "Couldn't start recording."
        }
    }

    func stopRecording(writeFailed: Bool = false) {
        guard let recorder else { return }
        self.recorder = nil
        recordingSince = nil
        level = 0
        let kept = recorder.stop()
        if writeFailed {
            notice = kept
                ? "Recording stopped: this iPhone couldn't save more audio. What it had so far is kept."
                : "Couldn't save that recording: this iPhone is out of space."
        } else if !kept {
            // Stopped before any audio reached disk: say so rather than signal a save.
            notice = "Nothing was recorded. Hold on a moment longer before stopping."
        }
        UINotificationFeedbackGenerator().notificationOccurred(writeFailed ? .error : kept ? .success : .warning)
        sync()
    }

    func saveNote(_ text: String) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        keep { try store.addNote(trimmed) }
    }

    /// Keeps image bytes as picked. A picture is first sized for the account
    /// (`ImageEncoder`); a screenshot is kept exactly as it is.
    /// The sizing takes a moment off the main thread, so the outbox write
    /// follows the tap by a few tens of milliseconds rather than blocking it.
    func saveImage(_ data: Data, kind: OutboxItem.Kind) {
        guard kind == .photo else {
            keep { try store.addImage(data, contentType: ImageBytes.contentType(data), kind: kind) }
            return
        }
        Task {
            // Never the bytes as they came: an unconverted HEIC is a picture most browsers can't show.
            guard let bytes = await Task.detached(priority: .userInitiated, operation: { ImageEncoder.photo(from: data) }).value else {
                notice = "Couldn't save that picture."
                return
            }
            keep { try store.addImage(bytes, contentType: ImageBytes.contentType(bytes), kind: .photo) }
        }
    }

    /// Keeps a frame from the camera.
    func savePhoto(_ image: UIImage) {
        guard let frame = image.cgImage else {
            // No bitmap behind it (rare): go through its bytes, which are sized the same way.
            if let data = image.jpegData(compressionQuality: 1) { saveImage(data, kind: .photo) } else { notice = "Couldn't save that picture." }
            return
        }
        let orientation = CGImagePropertyOrientation(image.imageOrientation).rawValue
        Task {
            guard let bytes = await Task.detached(priority: .userInitiated, operation: { ImageEncoder.photo(from: frame, orientation: orientation) }).value else {
                notice = "Couldn't save that picture."
                return
            }
            keep { try store.addImage(bytes, contentType: "image/jpeg", kind: .photo) }
        }
    }

    func discard(_ item: OutboxItem) {
        store.remove(item.id)
    }

    func retry(_ item: OutboxItem) {
        _ = try? store.update(item.id) {
            $0.state = $0.kind == .recording && $0.finalized ? .processing : .pending
            $0.attempts = 0
            $0.nextAttemptAt = nil
            $0.lastError = nil
        }
        sync()
    }

    private func keep(_ save: () throws -> OutboxItem) {
        do {
            _ = try Launch.signposter.withIntervalSignpost("save capture") { try save() }
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            sync()
        } catch {
            notice = "Couldn't save that: this iPhone is out of space."
        }
    }

    /// Things shared into Eavesy from other apps wait in the app group's inbox.
    func importShared() {
        guard let inbox = SharedInbox.url,
              let files = try? FileManager.default.contentsOfDirectory(at: inbox, includingPropertiesForKeys: [.creationDateKey]) else { return }
        guard !files.isEmpty, !importing else { return }
        importing = true
        Task {
            defer { importing = false }
            for file in files {
                let date = (try? file.resourceValues(forKeys: [.creationDateKey]).creationDate) ?? Date()
                // Read, and for a picture sized, off the main thread.
                let shared = await Task.detached(priority: .userInitiated) { () -> Shared? in
                    guard let data = try? Data(contentsOf: file) else { return nil }
                    if file.pathExtension == "txt" { return .note(String(decoding: data, as: UTF8.self)) }
                    // A PNG from the share sheet is almost always a screenshot, kept as it is.
                    if ImageBytes.contentType(data) == "image/png" { return .image(data, .screenshot) }
                    guard ImageEncoder.isImage(data) else { return .unreadable }
                    // Any other picture goes through the encoder: a GIF or WebP stays as it is,
                    // the rest is sized and made a JPEG. One that couldn't be made this time
                    // (nil) stays in the inbox.
                    return ImageEncoder.photo(from: data).map { .image($0, .photo) }
                }.value
                do {
                    switch shared {
                    case .note(let text): try store.addNote(text, at: date)
                    case .image(let data, let kind): try store.addImage(data, contentType: ImageBytes.contentType(data), kind: kind, at: date)
                    // Not a picture and never will be: nothing to keep.
                    case .unreadable: break
                    // Couldn't be read or sized just now: left in the inbox for the next launch.
                    case nil: continue
                    }
                    try FileManager.default.removeItem(at: file)
                } catch {
                    // Left in the inbox for the next launch.
                }
            }
            sync()
        }
    }

    private enum Shared: Sendable {
        case note(String)
        case image(Data, OutboxItem.Kind)
        case unreadable
    }

    // MARK: Sync

    /// Sends whatever is waiting, then sleeps until the next retry or transcript
    /// check. A run already under way is never cut short: the engine folds this
    /// call into it.
    func sync() {
        guard signedIn else { return }
        wake?.cancel()
        Task { [engine] in
            let before = store.items.filter { $0.state == .synced }.count
            let outcome = await engine.drain()
            if outcome == .signedOut { return tokenRejected() }
            if store.items.filter({ $0.state == .synced }).count != before { await refresh() }
            guard let next = await engine.nextWake() else { return }
            wake?.cancel()
            wake = Task {
                try? await Task.sleep(for: .seconds(max(next.timeIntervalSinceNow, 1)))
                if !Task.isCancelled { sync() }
            }
        }
    }

    /// Keeps uploading for the short while iOS allows after the app leaves the screen.
    func finishInBackground() {
        guard signedIn, store.items.contains(where: \.needsSync) else { return }
        let app = UIApplication.shared
        let background = BackgroundTask()
        background.id = app.beginBackgroundTask { MainActor.assumeIsolated { background.end() } }
        Task { [engine] in
            _ = await engine.drain()
            background.end()
        }
    }

    func becameActive() {
        Task {
            // Not before the outbox has been read: there would be nothing to send.
            await boot?.value
            revokePending()
            importShared()
            sync()
            listenLive()
            await refresh()
        }
    }

    /// Hears at once when another device saves something, and refreshes.
    private func listenLive() {
        guard signedIn, live == nil else { return }
        live = Task { [api] in
            var delay = 2.0
            while !Task.isCancelled {
                do {
                    let socket = URLSession.shared.webSocketTask(with: try await api.liveSocketURL())
                    socket.resume()
                    defer { socket.cancel(with: .goingAway, reason: nil) }
                    while !Task.isCancelled {
                        _ = try await socket.receive()
                        delay = 2
                        await self.refresh()
                    }
                } catch APIError.unauthorized {
                    return self.tokenRejected()
                } catch {
                    try? await Task.sleep(for: .seconds(delay))
                    delay = min(delay * 2, 120)
                }
            }
        }
    }

    func wentToBackground() {
        live?.cancel()
        live = nil
        finishInBackground()
    }

    // MARK: Account

    /// Browser-approved sign-in, as on the Mac: ask for a code, open the
    /// approval page, wait for the token.
    func beginSignIn() {
        pairing?.cancel()
        signIn = .starting
        pairing = Task {
            do {
                let start = try await api.startPairing(deviceId: deviceId, name: "Eavesy for iPhone")
                // Only ever open the server we asked.
                let page = start.verificationUrl
                guard page.scheme == base.scheme, page.host == base.host, page.port == base.port else {
                    throw APIError.network("unexpected sign-in address")
                }
                signIn = .waiting(start.verificationUrl)
                let deadline = Date().addingTimeInterval(Double(start.expiresInSec))
                var ending = "That sign-in link expired."
                while Date() < deadline {
                    try await Task.sleep(for: .seconds(2))
                    let token: String?
                    do {
                        token = try await api.pairingToken(code: start.code, deviceId: deviceId)
                    } catch let error as APIError where error.isPermanent {
                        // Waiting longer won't help. The server answers 404 for a code that
                        // expired or was already used; anything else is a refusal.
                        // 409: approving was refused because this iPhone still belongs to another account.
                        switch error {
                        case .http(404, _): break
                        case .http(409, _): ending = "This iPhone is still signed in to another Eavesy account. Tap Sign in again and use that account."
                        default: ending = "Eavesy didn't accept that sign-in. Try again."
                        }
                        break
                    } catch {
                        continue
                    }
                    guard let token else { continue }
                    credentials.save(token: token, for: base)
                    tokenBox.value = token
                    signedIn = true
                    signIn = .idle
                    becameActive()
                    return
                }
                signIn = .failed(ending)
            } catch is CancellationError {
                signIn = .idle
            } catch {
                signIn = .failed("Couldn't reach Eavesy. Check your connection.")
            }
        }
    }

    func cancelSignIn() {
        pairing?.cancel()
        pairing = nil
        signIn = .idle
    }

    func signOut() {
        // The token joins the ones waiting to be revoked before the account is
        // forgotten, so the revoke survives being offline or the app closing.
        var unsaved: [String] = []
        if let token = tokenBox.value {
            let waiting = pendingRevoke.tokens(for: base).filter { $0 != token } + [token]
            // If the Keychain won't take it, the one chance left is to revoke it now.
            if !pendingRevoke.save(tokens: waiting, for: base) { unsaved = [token] }
        }
        forgetAccount()
        revokeRetryAt = .distantPast
        revokePending(also: unsaved)
    }

    /// Revokes signed-out tokens on the server. Each stays in the Keychain
    /// until the server takes it or no longer knows it. A failure that might
    /// pass is tried again, with a growing wait, when the app opens, comes
    /// back to the front or finds a network.
    private func revokePending(also unsaved: [String] = []) {
        let tokens = pendingRevoke.tokens(for: base) + unsaved
        guard !revoking, !tokens.isEmpty, Date() >= revokeRetryAt else { return }
        revoking = true
        Task {
            defer { revoking = false }
            for token in tokens {
                do {
                    try await EavesyAPI(base: base) { token }.signOut()
                } catch let error as APIError where error.isPermanent || error == .unauthorized {
                    // Already gone, or never going to be accepted: nothing left to retry.
                } catch {
                    revokeFailures += 1
                    revokeRetryAt = Date().addingTimeInterval(min(30 * pow(2, Double(revokeFailures - 1)), 900))
                    return
                }
                // Read again: a sign-out since may have added one.
                pendingRevoke.save(tokens: pendingRevoke.tokens(for: base).filter { $0 != token }, for: base)
            }
            revokeFailures = 0
        }
    }

    /// For screens that call the API themselves: a rejected token signs the app out.
    func loadFailed(_ error: Error) {
        if case APIError.unauthorized = error { tokenRejected() }
    }

    /// The server no longer knows this phone. Captures stay; sign in again to sync them.
    private func tokenRejected() {
        guard signedIn else { return }
        forgetAccount()
        notice = "You've been signed out. Your captures are still on this iPhone."
    }

    private func forgetAccount() {
        wake?.cancel()
        live?.cancel()
        live = nil
        credentials.clear()
        tokenBox.value = nil
        signedIn = false
        account = nil
        remoteSessions = []
        remoteCaptures = []
        try? FileManager.default.removeItem(at: cacheURL)
    }
}

/// The short while iOS allows after the app leaves the screen. Ended once,
/// whether the upload finished or iOS called time.
@MainActor
private final class BackgroundTask {
    var id = UIBackgroundTaskIdentifier.invalid

    func end() {
        guard id != .invalid else { return }
        UIApplication.shared.endBackgroundTask(id)
        id = .invalid
    }
}

/// The token where a `@Sendable` closure can read it.
final class TokenBox: @unchecked Sendable {
    private let lock = NSLock()
    private var stored: String?

    init(_ value: String?) {
        stored = value
    }

    var value: String? {
        get { lock.withLock { stored } }
        set { lock.withLock { stored = newValue } }
    }
}

/// The folder the share extension leaves things in.
enum SharedInbox {
    static let group = "group.com.eavesy.mobile"

    static var url: URL? {
        guard let container = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group) else { return nil }
        let inbox = container.appendingPathComponent("Inbox", isDirectory: true)
        try? FileManager.default.createDirectory(at: inbox, withIntermediateDirectories: true)
        return inbox
    }
}
