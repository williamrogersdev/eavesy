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

/// A row in the library: something still in this phone's outbox, or
/// something in the account.
enum LibraryEntry: Identifiable {
    case local(OutboxItem)
    case remote(LibraryRow)

    var id: String {
        switch self {
        case .local(let item): "local-\(item.id.uuidString)"
        case .remote(let item): item.id
        }
    }

    var date: Date {
        switch self {
        case .local(let item): item.createdAt
        case .remote(let item): item.date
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
    private let libraryURL: URL
    /// Thumbnails and originals already fetched. Safe to lose.
    let media: MediaCache
    /// The account's library on this phone, opened after the first screen is up.
    private(set) var library: LibraryStore?
    private var librarySync: LibrarySync?
    /// Sends edits and deletes made here; they wait in the library until the account has them.
    private var writer: LibraryWriter?
    private var writeWake: Task<Void, Never>?
    private static let pageSize = 50

    /// A delete that can still be taken back.
    struct Deleted: Equatable {
        let id: String
        let title: String
        /// Set for something still in this phone's outbox.
        let local: UUID?
    }
    /// The last delete, while Undo is offered for it.
    private(set) var deleted: Deleted?
    /// Outbox items deleted but still within their undo window.
    private var hiddenLocal: Set<UUID> = []
    private var undoTimer: Task<Void, Never>?

    private(set) var items: [OutboxItem] = []
    /// What was kept on this phone has been read from disk. Until then the
    /// list is not empty, only not yet known.
    private(set) var loaded = false
    private var boot: Task<Void, Never>?
    /// The rows of the account's library that are loaded: the newest page,
    /// and each page scrolled to since.
    private(set) var remote: [LibraryRow] = []
    private(set) var hasMore = false
    private(set) var remoteCount = 0
    private(set) var filter = LibraryFilter.all
    private(set) var query = ""
    /// Goes up whenever the library changed, so a page showing one item reads it again.
    private(set) var revision = 0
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

    /// The meeting under way or about to start, from the account's calendars.
    private(set) var calendar: CalendarNow?
    /// What the user's meetings left open, a group per meeting.
    private(set) var todo: [TodoGroup] = []
    /// The conversation with Eavesy that is open, if one is.
    var asking: AskScope?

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
        libraryURL = support.appendingPathComponent("library.sqlite")
        media = MediaCache(root: FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("Media", isDirectory: true))
        // The list an earlier build kept whole in one file.
        let oldCache = support.appendingPathComponent("library.json")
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
            Task { @MainActor in
                self?.items = self?.store.items ?? []
                self?.readWords()
            }
        }
        path.pathUpdateHandler = { [weak self] update in
            guard update.status == .satisfied else { return }
            Task { @MainActor in
                // Not before the outbox has been read: there would be nothing to send.
                await self?.boot?.value
                self?.revokePending()
                self?.sync()
                self?.scheduleWrites()
            }
        }
        path.start(queue: .global(qos: .utility))
        QuickActions.shared.attach { [weak self] in self?.run($0) }

        // The first screen is drawn with nothing loaded. Reading the outbox and
        // the cached list happens off the main thread, and the list fills in.
        if signedIn, let saved = defaults.data(forKey: "account") { account = try? JSONDecoder().decode(Account.self, from: saved) }
        boot = Task { [weak self, store, libraryURL] in
            let library = await Task.detached(priority: .userInitiated) { () -> LibraryStore? in
                store.load()
                try? FileManager.default.removeItem(at: oldCache)
                return try? LibraryStore(url: libraryURL)
            }.value
            guard let self else { return }
            self.items = store.items
            self.library = library
            if let library {
                self.librarySync = LibrarySync(library: library, outbox: store, api: self.api, media: self.media)
                self.writer = LibraryWriter(library: library, outbox: store, api: self.api, media: self.media)
            }
            // Signed out before this finished: what the file holds belongs to no one now.
            if !self.signedIn { library?.clear() }
            self.reload()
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

    /// What the list shows, newest first: the loaded rows of the account's
    /// library, and what is still in this phone's outbox.
    var entries: [LibraryEntry] {
        // Something the account has and the outbox still holds is shown once, as the outbox's.
        let localIds = Set(items.map { $0.id.uuidString.lowercased() })
        let localRemoteIds = Set(items.compactMap(\.remoteId))
        var rows = remote
            .filter { !localRemoteIds.contains($0.remoteId) && !localIds.contains($0.clientId ?? "") }
            .map(LibraryEntry.remote)
        // Below the last loaded row the list isn't known yet; older outbox items wait for their page.
        let floor = hasMore ? remote.last?.date : nil
        rows += items.filter { item in
            !hiddenLocal.contains(item.id) && matches(item) && (floor.map { item.createdAt >= $0 } ?? true)
        }.map(LibraryEntry.local)
        return rows.sorted { $0.date > $1.date }
    }

    /// Nothing kept anywhere: the first-run page, not "no matches".
    var isEmpty: Bool { items.isEmpty && remoteCount == 0 }

    var waitingToSync: Int { items.filter { $0.state == .pending }.count }

    /// One entry by its row id, for the page that shows it.
    func entry(_ id: String) -> LibraryEntry? {
        _ = revision
        guard id.hasPrefix("local-") else { return library?.item(id).map(LibraryEntry.remote) }
        let uuid = String(id.dropFirst("local-".count))
        if let item = items.first(where: { $0.id.uuidString == uuid }), !hiddenLocal.contains(item.id) { return .local(item) }
        // It has left the outbox for the account while its page was open.
        return library?.item(clientId: uuid).map(LibraryEntry.remote)
    }

    /// Narrows the list to a kind, to what matches some words, or both.
    func show(_ filter: LibraryFilter, matching query: String) {
        guard filter != self.filter || query != self.query else { return }
        self.filter = filter
        self.query = query
        remote = []
        reload()
    }

    /// Reads the next page when the list is scrolled to its end.
    func loadMore() {
        guard hasMore, let library, let last = remote.last else { return }
        let page = library.page(filter, after: last, limit: Self.pageSize)
        remote += page
        hasMore = page.count == Self.pageSize
    }

    /// Reads the loaded rows again after something changed, keeping as many as were loaded.
    private var readingWords = false
    private var wordsTried: Set<UUID> = []

    private func reload() {
        guard let library, signedIn else {
            (remote, hasMore, remoteCount) = ([], false, 0)
            return
        }
        if query.isEmpty {
            let limit = max(Self.pageSize, remote.count)
            remote = library.page(filter, limit: limit)
            hasMore = remote.count == limit
        } else {
            remote = library.search(query, filter: filter, limit: 100)
            hasMore = false
        }
        remoteCount = library.count
        revision += 1
    }

    private func matches(_ item: OutboxItem) -> Bool {
        let kind: LibraryFilter = switch item.kind {
        case .recording: item.meeting == true ? .meetings : .voice
        case .note: .notes
        case .photo, .screenshot: .pictures
        }
        guard filter == .all || filter == kind else { return false }
        return query.isEmpty || [item.title, item.text ?? ""].contains { $0.localizedCaseInsensitiveContains(query) }
    }

    /// Brings in what changed in the account since the last time.
    func refresh() async {
        await boot?.value
        guard signedIn, let librarySync else { return }
        do {
            // The calendar is a nicety: its failure never hides the library.
            async let meetings = try? api.calendar()
            async let open = try? api.todo()
            try await librarySync.pull()
            calendar = await meetings ?? calendar
            todo = await open.map(Todo.groups) ?? todo
            if account == nil, let account = try? await api.account() {
                self.account = account
                UserDefaults.standard.set(try? JSONEncoder().encode(account), forKey: "account")
            }
        } catch APIError.unauthorized {
            tokenRejected()
        } catch {
            // Offline: what the phone already has stays on screen.
        }
        reload()
    }

    // MARK: Edit and delete

    /// Whether `entry` can be deleted from here: not a recording still being made or written down.
    func canDelete(_ entry: LibraryEntry) -> Bool {
        guard case .local(let item) = entry else { return signedIn }
        return item.state != .recording && item.state != .processing
    }

    /// Hides `entry` at once and deletes it everywhere after a few seconds,
    /// unless Undo is tapped first. Every other device drops it through the feed.
    func delete(_ entry: LibraryEntry) {
        guard canDelete(entry) else { return }
        // A new delete ends the last one's undo: it goes now.
        commitLocalDelete()
        switch entry {
        case .remote(let row):
            guard let writer else { return }
            writer.delete(row)
            deleted = Deleted(id: row.id, title: row.title, local: nil)
            reload()
            scheduleWrites()
        case .local(let item):
            hiddenLocal.insert(item.id)
            deleted = Deleted(id: "local-\(item.id.uuidString)", title: item.title, local: item.id)
        }
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        undoTimer?.cancel()
        undoTimer = Task {
            try? await Task.sleep(for: .seconds(LibraryWriter.undoWindow))
            guard !Task.isCancelled else { return }
            commitLocalDelete()
            deleted = nil
        }
    }

    func undoDelete() {
        guard let deleted else { return }
        undoTimer?.cancel()
        self.deleted = nil
        if let local = deleted.local {
            hiddenLocal.remove(local)
        } else if writer?.undoDelete(deleted.id) == false {
            notice = "That was already deleted."
        }
        reload()
    }

    /// An outbox item past its undo window leaves the phone. One the account
    /// already has goes from the account too.
    private func commitLocalDelete() {
        guard let local = deleted?.local, hiddenLocal.contains(local) else { return }
        hiddenLocal.remove(local)
        guard let item = store.item(local) else { return }
        store.remove(local)
        guard signedIn, let remoteId = item.remoteId else { return }
        if item.kind == .recording && !item.finalized {
            // Half sent: the account's copy is still being made, which a cancel removes.
            Task { [api] in try? await api.cancelSession(meetingId: remoteId) }
        } else {
            library?.queueDelete("\(item.kind == .recording ? "session" : "capture"):\(remoteId)", due: Date())
            scheduleWrites()
        }
    }

    /// Whether `entry`'s text can be changed here: a note this phone can send back.
    func canEdit(_ entry: LibraryEntry) -> Bool {
        switch entry {
        case .local(let item): item.kind == .note && item.state != .failed && (item.remoteId == nil || library?.item(clientId: item.id.uuidString) != nil)
        // Once its text is on this phone: the editor starts from it.
        case .remote(let row): row.kind == .note && row.clientId != nil && row.body != nil && signedIn
        }
    }

    /// Saves a note's new text. On this phone it shows at once; the account gets
    /// it unless the note changed elsewhere first, and then both texts are kept.
    func saveEdit(_ entry: LibraryEntry, text: String) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        switch entry {
        case .remote(let row):
            writer?.edit(row, text: trimmed)
        case .local(let item):
            if item.remoteId == nil {
                // Not sent yet: the outbox copy is what goes up.
                do {
                    try Data(trimmed.utf8).write(to: store.folder(for: item.id).appendingPathComponent(item.file ?? "note.md"), options: .atomic)
                    try store.update(item.id) {
                        $0.text = trimmed
                        $0.title = OutboxStore.noteTitle(trimmed)
                    }
                } catch {
                    notice = "Couldn't save that: this iPhone is out of space."
                }
                return
            }
            guard let row = library?.item(clientId: item.id.uuidString) else { return }
            writer?.edit(row, text: trimmed)
            _ = try? store.update(item.id) { $0.text = trimmed; $0.title = OutboxStore.noteTitle(trimmed) }
        }
        reload()
        scheduleWrites()
    }

    /// Sends the edits and deletes that are due, then sleeps until the next one.
    func scheduleWrites() {
        guard signedIn, let writer else { return }
        writeWake?.cancel()
        writeWake = Task {
            do {
                let outcomes = try await writer.flush()
                for outcome in outcomes {
                    switch outcome {
                    case .keptBoth(let title):
                        notice = "\u{201C}\(title)\u{201D} changed on another device before your edit arrived. Both are kept: your edit is a new note."
                    case .refused(let title, let message):
                        notice = "Couldn't change \u{201C}\(title)\u{201D}: \(message)"
                    }
                }
                if !outcomes.isEmpty { sync() }
            } catch {
                return tokenRejected()
            }
            reload()
            guard let next = writer.nextDue(), !Task.isCancelled else { return }
            try? await Task.sleep(for: .seconds(max(next.timeIntervalSinceNow, 0) + 0.2))
            if !Task.isCancelled { scheduleWrites() }
        }
    }

    /// Keeps a note's text once it has been read, so it opens and searches offline.
    func remember(text: String, for item: LibraryRow) {
        library?.setBody(text, for: item.id)
        revision += 1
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

    /// `meeting`: record this calendar meeting, so the account files the
    /// recording under it with who was invited.
    func startRecording(for meeting: CalendarEvent? = nil) async {
        // Claimed before the first await, so two quick taps start one recording.
        guard recorder == nil, !startingRecording else { return }
        startingRecording = true
        defer { startingRecording = false }
        guard await Recorder.micAllowed() else {
            notice = Recorder.Failure.micDenied.localizedDescription
            return
        }
        do {
            let recorder = try Recorder(store: store, meeting: meeting?.title)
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

    /// Reads the words in pictures that haven't been read yet, one at a time
    /// and off the main thread, so they search on this phone whether or not it
    /// is signed in. One that was already in the account goes up again with its words.
    private func readWords() {
        guard !readingWords,
              let item = items.first(where: { ($0.kind == .photo || $0.kind == .screenshot) && $0.text == nil && !wordsTried.contains($0.id) }),
              let file = store.fileURL(item) else { return }
        readingWords = true
        wordsTried.insert(item.id)
        let store = store
        Task {
            let words = await Task.detached(priority: .utility) { TextReader.read(file) ?? "" }.value
            readingWords = false
            let saved = try? store.update(item.id) {
                guard $0.text == nil else { return }
                $0.text = words
                if !words.isEmpty, $0.state == .synced, $0.textUploaded != true { $0.state = .pending }
            }
            if saved?.state == .pending { sync() }
            // Saving tells the observer, which comes back here for the next one;
            // when nothing was saved, ask for it directly.
            if saved == nil { readWords() }
        }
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
            scheduleWrites()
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
        writeWake?.cancel()
        undoTimer?.cancel()
        deleted = nil
        live?.cancel()
        live = nil
        credentials.clear()
        tokenBox.value = nil
        signedIn = false
        account = nil
        calendar = nil
        todo = []
        UserDefaults.standard.removeObject(forKey: "account")
        library?.clear()
        media.clear()
        reload()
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
