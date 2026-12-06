import Foundation

/// Something captured on this phone. It is written here before the network is
/// trusted, and stays as the phone's own copy after it has synced.
public struct OutboxItem: Codable, Identifiable, Sendable, Equatable {
    public enum Kind: String, Codable, Sendable { case recording, note, photo, screenshot }

    public enum State: String, Codable, Sendable {
        /// Audio is still being captured.
        case recording
        /// Waiting to go up (or part-way up).
        case pending
        /// A recording that is up and being transcribed.
        case processing
        /// In the account.
        case synced
        /// The server refused it; `lastError` says why. Kept on the phone.
        case failed
    }

    public struct Segment: Codable, Sendable, Equatable {
        public var index: Int
        public var file: String
        public var startMs: Int
        public var durationMs: Int
        public var uploaded = false

        public init(index: Int, file: String, startMs: Int, durationMs: Int) {
            self.index = index
            self.file = file
            self.startMs = startMs
            self.durationMs = durationMs
        }
    }

    /// Also the id the server dedupes on (`clientSessionId` / `x-client-capture-id`).
    public var id: UUID
    public var kind: Kind
    public var title: String
    public var createdAt: Date
    public var state: State
    /// The note or image file, inside the item's folder.
    public var file: String?
    public var contentType: String?
    /// A note's text, the words read in a picture, or what the cloud wrote about a recording.
    public var text: String?
    public var segments: [Segment] = []
    public var durationMs = 0
    /// The meeting or capture id once the server has it.
    public var remoteId: String?
    public var finalized = false
    /// An image's small picture has been given to the account. Optional so
    /// items saved by an earlier build still load.
    public var thumbUploaded: Bool?
    /// The words read in an image (kept in `text`) have been given to the
    /// account. Optional for the same reason.
    public var textUploaded: Bool?
    /// A recording of a meeting: the account links it to the calendar event it
    /// falls in and names it after that. Optional for the same reason.
    public var meeting: Bool?
    public var attempts = 0
    public var nextAttemptAt: Date?
    public var lastError: String?

    public init(id: UUID = UUID(), kind: Kind, title: String, createdAt: Date = Date(), state: State = .pending) {
        self.id = id
        self.kind = kind
        self.title = title
        self.createdAt = createdAt
        self.state = state
    }

    /// Still has work for the sync engine.
    public var needsSync: Bool { state == .recording || state == .pending || state == .processing }
}

/// The on-disk outbox: one folder per item holding `item.json` and its files.
/// Writes are atomic, so a kill mid-save leaves the previous copy.
public final class OutboxStore: @unchecked Sendable {
    public let root: URL
    private let lock = NSLock()
    private var cache: [UUID: OutboxItem] = [:]
    private var observers: [@Sendable () -> Void] = []

    /// Whether `load` turns an item left mid-recording into one ready to send.
    /// Only the process that records (the app) does; the share extension
    /// would otherwise end a recording the app is still making.
    private let recovers: Bool

    /// `loadNow: false` leaves reading what is already on disk to `load()`, so
    /// an app can draw its first screen before touching the outbox.
    public init(root: URL, loadNow: Bool = true, recovers: Bool = true) throws {
        self.root = root
        self.recovers = recovers
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        if loadNow { load() }
    }

    /// Reads what is on disk: items this store doesn't hold yet, and newer
    /// copies of ones it does (another process, the share extension, may have
    /// saved or changed them). Safe to call off the main thread and more than
    /// once: anything saved in this process since the store was made (a
    /// recording that has just started, say) is never replaced by an older read.
    public func load() {
        var found: [OutboxItem] = []
        for folder in (try? FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: nil)) ?? [] {
            guard UUID(uuidString: folder.lastPathComponent) != nil, let item = Self.read(folder) else { continue }
            found.append(item)
        }
        lock.withLock {
            for item in found where FileManager.default.fileExists(atPath: folder(for: item.id).path) {
                if let held = cache[item.id] {
                    // Read again under the lock: the copy read above may be older than one saved meanwhile.
                    if held != item, let current = withFileLock(item.id, { Self.read(folder(for: item.id)) }) { cache[item.id] = current }
                    continue
                }
                guard var item = withFileLock(item.id, { Self.read(folder(for: item.id)) }) else { continue }
                // The app died while recording: what reached disk is the recording.
                // Written back, so every process (and every later update) sees it.
                if item.state == .recording, recovers {
                    item.state = .pending
                    try? write(item)
                }
                cache[item.id] = item
            }
        }
        notify()
    }

    private static func read(_ folder: URL) -> OutboxItem? {
        guard let data = try? Data(contentsOf: folder.appendingPathComponent("item.json")) else { return nil }
        return try? JSONDecoder().decode(OutboxItem.self, from: data)
    }

    private func write(_ item: OutboxItem) throws {
        try JSONEncoder().encode(item).write(to: folder(for: item.id).appendingPathComponent("item.json"), options: .atomic)
    }

    /// Holds an item's lock file while `body` runs, so two processes changing
    /// one item take turns. Held for a read and a write, never across a wait,
    /// so iOS never suspends a process holding it.
    private func withFileLock<T>(_ id: UUID, _ body: () throws -> T) rethrows -> T {
        let fd = open(folder(for: id).appendingPathComponent(".lock").path, O_CREAT | O_RDWR, 0o644)
        guard fd >= 0 else { return try body() }
        flock(fd, LOCK_EX)
        defer {
            flock(fd, LOCK_UN)
            close(fd)
        }
        return try body()
    }

    public func folder(for id: UUID) -> URL {
        root.appendingPathComponent(id.uuidString.lowercased(), isDirectory: true)
    }

    public func fileURL(_ item: OutboxItem) -> URL? {
        item.file.map { folder(for: item.id).appendingPathComponent($0) }
    }

    /// Newest first.
    public var items: [OutboxItem] {
        lock.withLock { cache.values.sorted { $0.createdAt > $1.createdAt } }
    }

    public func item(_ id: UUID) -> OutboxItem? {
        lock.withLock { cache[id] }
    }

    public func save(_ item: OutboxItem) throws {
        let dir = folder(for: item.id)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try lock.withLock {
            try withFileLock(item.id) { try write(item) }
            cache[item.id] = item
        }
        notify()
    }

    /// Reads, changes and saves one item, so the recorder, the sync engine and
    /// another process never overwrite each other's fields. The change is made
    /// to the copy on disk, which is never older than this store's.
    @discardableResult
    public func update(_ id: UUID, _ change: (inout OutboxItem) -> Void) throws -> OutboxItem? {
        let updated: OutboxItem? = try lock.withLock {
            try withFileLock(id) {
                guard FileManager.default.fileExists(atPath: folder(for: id).path),
                      var item = Self.read(folder(for: id)) ?? cache[id] else { return nil }
                change(&item)
                try write(item)
                cache[id] = item
                return item
            }
        }
        if updated != nil { notify() }
        return updated
    }

    public func remove(_ id: UUID) {
        // The folder goes under the lock too, so `load` never finds it without its cache entry.
        lock.withLock {
            cache.removeValue(forKey: id)
            try? FileManager.default.removeItem(at: folder(for: id))
        }
        notify()
    }

    public func observe(_ observer: @escaping @Sendable () -> Void) {
        lock.withLock { observers.append(observer) }
    }

    private func notify() {
        let current = lock.withLock { observers }
        current.forEach { $0() }
    }
}

public extension OutboxStore {
    /// Saves a note as Markdown, ready to sync.
    @discardableResult
    func addNote(_ text: String, at date: Date = Date()) throws -> OutboxItem {
        var item = OutboxItem(kind: .note, title: Self.noteTitle(text), createdAt: date)
        item.file = "note.md"
        item.contentType = "text/markdown"
        item.text = text
        try FileManager.default.createDirectory(at: folder(for: item.id), withIntermediateDirectories: true)
        try Data(text.utf8).write(to: folder(for: item.id).appendingPathComponent("note.md"), options: .atomic)
        try save(item)
        return item
    }

    /// Saves image bytes (a photo or a screenshot), ready to sync.
    @discardableResult
    func addImage(_ data: Data, contentType: String, kind: OutboxItem.Kind, at date: Date = Date()) throws -> OutboxItem {
        let ext = Self.fileExtension(contentType)
        var item = OutboxItem(kind: kind, title: kind == .screenshot ? "Screenshot" : "Photo", createdAt: date)
        item.file = "image.\(ext)"
        item.contentType = contentType
        try FileManager.default.createDirectory(at: folder(for: item.id), withIntermediateDirectories: true)
        try data.write(to: folder(for: item.id).appendingPathComponent(item.file!), options: .atomic)
        try save(item)
        return item
    }

    /// Keeps an image file by copying it, never reading it whole into memory:
    /// what the share extension uses, which has little memory to spare.
    @discardableResult
    func addImage(file: URL, contentType: String, kind: OutboxItem.Kind, at date: Date = Date()) throws -> OutboxItem {
        var item = OutboxItem(kind: kind, title: kind == .screenshot ? "Screenshot" : "Photo", createdAt: date)
        item.file = "image.\(Self.fileExtension(contentType))"
        item.contentType = contentType
        let dir = folder(for: item.id)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        do {
            try FileManager.default.copyItem(at: file, to: dir.appendingPathComponent(item.file!))
            try save(item)
        } catch {
            try? FileManager.default.removeItem(at: dir)
            throw error
        }
        return item
    }

    static func fileExtension(_ contentType: String) -> String {
        ["image/png": "png", "image/heic": "heic", "image/webp": "webp", "image/gif": "gif"][contentType] ?? "jpg"
    }

    /// A note is named after its first line, as on the Mac.
    public static func noteTitle(_ text: String) -> String {
        let line = text.split(whereSeparator: \.isNewline).first.map(String.init) ?? ""
        let cleaned = line.trimmingCharacters(in: CharacterSet(charactersIn: "#*-> ").union(.whitespaces))
        return cleaned.isEmpty ? "Note" : String(cleaned.prefix(80))
    }
}
