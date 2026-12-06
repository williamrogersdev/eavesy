import Foundation
import SQLite3

/// One thing in the account as this phone knows it: a recording or a capture,
/// from any device.
public struct LibraryRow: Sendable, Identifiable, Equatable {
    public enum Kind: String, Sendable, Codable { case recording, note, photo, screenshot }

    /// `session:<id>` or `capture:<id>`: the two kinds of thing have separate ids.
    public var id: String
    public var remoteId: String
    /// The id the capturing device gave it; an outbox item's own id when this phone made it.
    public var clientId: String?
    public var isSession: Bool
    public var kind: Kind
    public var title: String
    /// A line about what is inside: a recording's summary, the words in a picture.
    public var preview: String?
    /// A note's whole text, once this phone has read it.
    public var body: String?
    public var contentType: String?
    public var durationSec: Double?
    /// Milliseconds since 1970, as the server sends them.
    public var createdAt: Double
    public var updatedAt: Double
    public var hasThumb: Bool
    public var deviceName: String?
    public var thisDevice: Bool
    public var source: String?
    /// The account says this recording is a meeting: started as one, linked to a calendar event, or the bot's.
    public var meeting = false

    public var date: Date { Date(timeIntervalSince1970: createdAt / 1_000) }

    public var isMeeting: Bool { kind == .recording && (meeting || source == "bot") }
}

/// One row of the account's change feed (`GET /api/devices/changes`).
public struct LibraryChange: Decodable, Sendable, Equatable {
    public var type: String
    public var id: String
    public var clientId: String?
    public var kind: String
    public var title: String?
    public var preview: String?
    public var contentType: String?
    public var bytes: Int?
    public var durationSec: Double?
    public var createdAt: Double
    public var updatedAt: Double
    public var deletedAt: Double?
    public var hasThumb: Bool?
    public var deviceName: String?
    public var thisDevice: Bool?
    public var source: String?
    /// Recordings only: made as a meeting. Absent from a server that doesn't say.
    public var meeting: Bool? = nil

    public var key: String { "\(type):\(id)" }
}

public struct ChangePage: Decodable, Sendable {
    public var items: [LibraryChange]
    public var cursor: String
    public var more: Bool
}

/// Which rows a list shows.
public enum LibraryFilter: Sendable, Equatable {
    case all, voice, meetings, notes, pictures

    fileprivate var sql: String? {
        switch self {
        case .all: nil
        case .voice: "items.kind = 'recording' AND NOT (items.meeting = 1 OR IFNULL(items.source, '') = 'bot')"
        case .meetings: "items.kind = 'recording' AND (items.meeting = 1 OR IFNULL(items.source, '') = 'bot')"
        case .notes: "items.kind = 'note'"
        case .pictures: "items.kind IN ('photo', 'screenshot')"
        }
    }
}

/// An edit or delete made on this phone that the account hasn't taken yet.
public struct PendingChange: Sendable, Equatable {
    public enum Action: String, Sendable { case delete, edit }
    public var key: String
    public var action: Action
    /// An edit's whole new text, and the title that goes with it.
    public var text: String?
    public var title: String?
    /// The note's change time when the edit began.
    public var baseUpdatedAt: Double?
    public var due: Date
    public var attempts: Int
    public var remoteId: String
    public var clientId: String?
    /// The row's own title, for saying what happened to it.
    public var itemTitle: String?

    public var isSession: Bool { key.hasPrefix("session:") }
}

public struct LibraryError: Error, Equatable, Sendable {
    public let message: String
}

/// The account's library on this phone: a SQLite file that the change feed
/// keeps current. Lists read a page at a time, so opening the app costs the
/// same with fifty items or fifty thousand, and search works with no network.
public final class LibraryStore: @unchecked Sendable {
    private static let schemaVersion: Int32 = 2
    /// Recursive: statements inside `transaction` take it again.
    private let lock = NSRecursiveLock()
    private var db: OpaquePointer?

    public init(url: URL) throws {
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        do {
            try open(url)
            try migrate()
        } catch {
            // A file this build can't read is a cache gone bad: the account still has everything.
            sqlite3_close(db)
            db = nil
            for suffix in ["", "-wal", "-shm"] { try? FileManager.default.removeItem(atPath: url.path + suffix) }
            try open(url)
            try migrate()
        }
    }

    deinit {
        sqlite3_close(db)
    }

    private func open(_ url: URL) throws {
        let flags = SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX
        guard sqlite3_open_v2(url.path, &db, flags, nil) == SQLITE_OK else {
            let message = db.map { String(cString: sqlite3_errmsg($0)) } ?? "can't open"
            sqlite3_close(db)
            db = nil
            throw LibraryError(message: message)
        }
        sqlite3_busy_timeout(db, 2_000)
        try exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;")
    }

    private func migrate() throws {
        var version: Int32 = 0
        try query("PRAGMA user_version") { version = sqlite3_column_int($0, 0) }
        guard version != Self.schemaVersion else { return }
        guard version < Self.schemaVersion else { throw LibraryError(message: "schema \(version) is newer than this build") }
        if version == 0 { try createV1() }
        // 2: which recordings are meetings, and edits and deletes made here that the
        // account hasn't taken yet. The feed is read again from the beginning, so
        // rows already here learn the new field.
        try exec("""
        BEGIN;
        ALTER TABLE items ADD COLUMN meeting INTEGER NOT NULL DEFAULT 0;
        CREATE TABLE pending (
            key TEXT PRIMARY KEY,
            action TEXT NOT NULL,
            text TEXT,
            title TEXT,
            base_updated_at REAL,
            due_at REAL NOT NULL,
            attempts INTEGER NOT NULL DEFAULT 0
        );
        DELETE FROM sync_state WHERE name = 'cursor';
        PRAGMA user_version = 2;
        COMMIT;
        """)
    }

    private func createV1() throws {
        try exec("""
        BEGIN;
        CREATE TABLE items (
            key TEXT PRIMARY KEY,
            remote_id TEXT NOT NULL,
            client_id TEXT,
            is_session INTEGER NOT NULL,
            kind TEXT NOT NULL,
            title TEXT NOT NULL,
            preview TEXT,
            body TEXT,
            content_type TEXT,
            duration_sec REAL,
            created_at REAL NOT NULL,
            updated_at REAL NOT NULL,
            has_thumb INTEGER NOT NULL DEFAULT 0,
            device_name TEXT,
            this_device INTEGER NOT NULL DEFAULT 0,
            source TEXT
        );
        CREATE INDEX items_by_date ON items (created_at DESC, key DESC);
        CREATE INDEX items_by_client ON items (client_id);
        CREATE VIRTUAL TABLE items_fts USING fts5 (
            title, preview, body, content = 'items', content_rowid = 'rowid',
            tokenize = 'unicode61 remove_diacritics 2'
        );
        CREATE TRIGGER items_ai AFTER INSERT ON items BEGIN
            INSERT INTO items_fts (rowid, title, preview, body) VALUES (new.rowid, new.title, new.preview, new.body);
        END;
        CREATE TRIGGER items_ad AFTER DELETE ON items BEGIN
            INSERT INTO items_fts (items_fts, rowid, title, preview, body) VALUES ('delete', old.rowid, old.title, old.preview, old.body);
        END;
        CREATE TRIGGER items_au AFTER UPDATE ON items BEGIN
            INSERT INTO items_fts (items_fts, rowid, title, preview, body) VALUES ('delete', old.rowid, old.title, old.preview, old.body);
            INSERT INTO items_fts (rowid, title, preview, body) VALUES (new.rowid, new.title, new.preview, new.body);
        END;
        CREATE TABLE sync_state (name TEXT PRIMARY KEY, value TEXT NOT NULL);
        PRAGMA user_version = 1;
        COMMIT;
        """)
    }

    // MARK: The change feed

    /// Where the feed was read up to, or nil to start from the beginning.
    public var cursor: String? {
        var value: String?
        try? query("SELECT value FROM sync_state WHERE name = 'cursor'") { value = Self.text($0, 0) }
        return value
    }

    /// Applies one page of the feed and remembers where it ended, together:
    /// a crash in between repeats the page rather than skipping it.
    /// Returns the keys of the rows that were removed.
    @discardableResult
    public func apply(_ changes: [LibraryChange], cursor: String) throws -> [String] {
        var removed: [String] = []
        try transaction {
            for change in changes {
                if change.deletedAt != nil {
                    try run("DELETE FROM items WHERE key = ?", [change.key])
                    // Gone from the account: an edit or delete still waiting here has nothing left to act on.
                    try run("DELETE FROM pending WHERE key = ?", [change.key])
                    removed.append(change.key)
                } else {
                    try upsert(change)
                }
            }
            try run("INSERT INTO sync_state (name, value) VALUES ('cursor', ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value", [cursor])
        }
        return removed
    }

    /// Rows to show before the feed has been read at all. The cursor stays
    /// where it was: the feed still has to be read from the beginning.
    public func seed(_ changes: [LibraryChange]) throws {
        try transaction {
            for change in changes where change.deletedAt == nil { try upsert(change) }
        }
    }

    private func upsert(_ change: LibraryChange) throws {
        guard let kind = Self.kind(of: change) else { return }
        // A note's text is kept until the note changes; then it is read again.
        try run("""
        INSERT INTO items (key, remote_id, client_id, is_session, kind, title, preview, content_type, duration_sec,
                           created_at, updated_at, has_thumb, device_name, this_device, source, meeting)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (key) DO UPDATE SET
            client_id = excluded.client_id, kind = excluded.kind, title = excluded.title, preview = excluded.preview,
            content_type = excluded.content_type, duration_sec = excluded.duration_sec, created_at = excluded.created_at,
            body = CASE WHEN excluded.updated_at = items.updated_at THEN items.body ELSE NULL END,
            updated_at = excluded.updated_at, has_thumb = excluded.has_thumb, device_name = excluded.device_name,
            this_device = excluded.this_device, source = excluded.source, meeting = excluded.meeting
        """, [
            change.key, change.id, change.clientId?.lowercased(), change.type == "session", kind.rawValue,
            change.title?.isEmpty == false ? change.title! : Self.untitled(kind), change.preview, change.contentType,
            change.durationSec, change.createdAt, change.updatedAt, change.hasThumb ?? false, change.deviceName,
            change.thisDevice ?? false, change.source, change.meeting ?? false,
        ])
    }

    private static func kind(of change: LibraryChange) -> LibraryRow.Kind? {
        if change.type == "session" { return .recording }
        switch change.kind {
        case "note": return .note
        case "photo": return .photo
        // An image filed before pictures had a mode of their own.
        case "screenshot", "image": return .screenshot
        default: return nil
        }
    }

    private static func untitled(_ kind: LibraryRow.Kind) -> String {
        switch kind {
        case .recording: "Recording"
        case .note: "Note"
        case .photo: "Picture"
        case .screenshot: "Screenshot"
        }
    }

    // MARK: Reading

    /// A page of the list, newest first. `after` is the last row of the page before.
    public func page(_ filter: LibraryFilter = .all, after: LibraryRow? = nil, limit: Int = 50) -> [LibraryRow] {
        var clauses = [Self.notDeleting]
        var values: [Any?] = []
        if let sql = filter.sql { clauses.append("(\(sql))") }
        if let after {
            clauses.append("(items.created_at < ? OR (items.created_at = ? AND items.key < ?))")
            values += [after.createdAt, after.createdAt, after.id]
        }
        let filtering = "WHERE " + clauses.joined(separator: " AND ")
        return rows("SELECT \(Self.columns) FROM items \(Self.edits) \(filtering) ORDER BY items.created_at DESC, items.key DESC LIMIT ?", values + [limit])
    }

    /// Items whose title, preview or text has every word of `text`, best match first.
    /// The last word matches as a prefix, so results arrive while typing.
    ///
    /// A time or a kind in what was typed is a filter, not words: "meetings last week"
    /// lists last week's meetings, and "pricing yesterday" looks for pricing in
    /// yesterday's items. A kind the user picked (`filter`) wins over one they typed.
    public func search(_ text: String, filter: LibraryFilter = .all, limit: Int = 50,
                       now: Date = Date(), calendar: Calendar = .current) -> [LibraryRow] {
        let asked = SearchQuery(text, now: now, calendar: calendar)
        var clauses = [Self.notDeleting]
        var values: [Any?] = []
        if let sql = (filter == .all ? asked.filter ?? .all : filter).sql { clauses.append("(\(sql))") }
        if let since = asked.since { clauses.append("items.created_at >= ?"); values.append(since) }
        if let until = asked.until { clauses.append("items.created_at <= ?"); values.append(until) }
        let filtering = clauses.joined(separator: " AND ")

        guard !asked.words.isEmpty else {
            // Only a time or a kind was named: what is in it, newest first.
            guard asked.understood else { return [] }
            return rows("SELECT \(Self.columns) FROM items \(Self.edits) WHERE \(filtering) ORDER BY items.created_at DESC, items.key DESC LIMIT ?", values + [limit])
        }
        let match = asked.words.map { "\"\($0)\"" }.joined(separator: " ") + "*"
        return rows("""
        SELECT \(Self.columns) FROM items_fts JOIN items ON items.rowid = items_fts.rowid \(Self.edits)
        WHERE items_fts MATCH ? AND \(filtering)
        ORDER BY items_fts.rank, items.created_at DESC
        LIMIT ?
        """, [match] + values + [limit])
    }

    public func item(_ id: String) -> LibraryRow? {
        rows("SELECT \(Self.columns) FROM items \(Self.edits) WHERE items.key = ?", [id]).first
    }

    /// The row for something a device captured under this id (an outbox item's own id).
    public func item(clientId: String) -> LibraryRow? {
        rows("SELECT \(Self.columns) FROM items \(Self.edits) WHERE items.client_id = ? LIMIT 1", [clientId.lowercased()]).first
    }

    /// Which of these client ids the account already has: an outbox item whose
    /// id is here no longer needs its own row, or its files.
    public func known(clientIds: [String]) -> Set<String> {
        guard !clientIds.isEmpty else { return [] }
        let marks = Array(repeating: "?", count: clientIds.count).joined(separator: ", ")
        var found = Set<String>()
        try? query("SELECT client_id FROM items WHERE client_id IN (\(marks))", clientIds.map { $0.lowercased() }) {
            if let id = Self.text($0, 0) { found.insert(id) }
        }
        return found
    }

    public var count: Int {
        var total = 0
        try? query("SELECT COUNT(*) FROM items WHERE \(Self.notDeleting)") { total = Int(sqlite3_column_int64($0, 0)) }
        return total
    }

    // MARK: Writing from this phone

    /// Keeps a note's text, so it reads and searches offline.
    public func setBody(_ body: String, for id: String) {
        try? run("UPDATE items SET body = ? WHERE key = ?", [body, id])
    }

    /// Shows an edit or a delete made here before the feed confirms it.
    public func rename(_ id: String, title: String) {
        try? run("UPDATE items SET title = ? WHERE key = ?", [title, id])
    }

    public func remove(_ id: String) {
        try? run("DELETE FROM items WHERE key = ?", [id])
    }

    /// A note as the account now has it, after an edit from here went through.
    public func saved(_ id: String, body: String, title: String, updatedAt: Double) {
        try? run("UPDATE items SET body = ?, title = ?, updated_at = ? WHERE key = ?", [body, title, updatedAt, id])
    }

    /// Forgets the text kept for a note, so its page reads the account's copy again.
    public func forgetBody(_ id: String) {
        try? run("UPDATE items SET body = NULL WHERE key = ?", [id])
    }

    // MARK: Edits and deletes waiting to be sent

    /// Hides a row now and sends its delete at `due`, unless `undoDelete` comes first.
    public func queueDelete(_ id: String, due: Date) {
        try? run("""
        INSERT INTO pending (key, action, due_at) VALUES (?, 'delete', ?)
        ON CONFLICT (key) DO UPDATE SET action = 'delete', text = NULL, title = NULL, due_at = excluded.due_at, attempts = 0
        """, [id, due.timeIntervalSince1970])
    }

    /// Brings a row back. False when its delete has already been sent.
    @discardableResult
    public func undoDelete(_ id: String) -> Bool {
        var undone = false
        try? transaction {
            var waiting = false
            try query("SELECT 1 FROM pending WHERE key = ? AND action = 'delete'", [id]) { _ in waiting = true }
            guard waiting else { return }
            try run("DELETE FROM pending WHERE key = ?", [id])
            undone = true
        }
        return undone
    }

    /// Shows a note's new text at once and sends it at `due`. A second edit
    /// before the first is sent keeps the first's starting point, so the
    /// conflict check still compares with what the user began from.
    public func queueEdit(_ id: String, text: String, title: String, from updatedAt: Double, due: Date) {
        try? run("""
        INSERT INTO pending (key, action, text, title, base_updated_at, due_at) VALUES (?, 'edit', ?, ?, ?, ?)
        ON CONFLICT (key) DO UPDATE SET text = excluded.text, title = excluded.title, due_at = excluded.due_at, attempts = 0
        WHERE pending.action = 'edit'
        """, [id, text, title, updatedAt, due.timeIntervalSince1970])
    }

    /// Everything waiting, soonest first.
    public var pending: [PendingChange] {
        var out: [PendingChange] = []
        try? query("""
        SELECT pending.key, pending.action, pending.text, pending.title, pending.base_updated_at, pending.due_at,
               pending.attempts, items.remote_id, items.client_id, items.title
        FROM pending LEFT JOIN items ON items.key = pending.key ORDER BY pending.due_at
        """) { row in
            guard let key = Self.text(row, 0), let action = Self.text(row, 1).flatMap(PendingChange.Action.init(rawValue:)) else { return }
            out.append(PendingChange(
                key: key,
                action: action,
                text: Self.text(row, 2),
                title: Self.text(row, 3),
                baseUpdatedAt: sqlite3_column_type(row, 4) == SQLITE_NULL ? nil : sqlite3_column_double(row, 4),
                due: Date(timeIntervalSince1970: sqlite3_column_double(row, 5)),
                attempts: Int(sqlite3_column_int(row, 6)),
                remoteId: Self.text(row, 7) ?? String(key.split(separator: ":", maxSplits: 1).last ?? ""),
                clientId: Self.text(row, 8),
                itemTitle: Self.text(row, 9)
            ))
        }
        return out
    }

    /// Tries a change again at `due`.
    public func postpone(_ id: String, to due: Date) {
        try? run("UPDATE pending SET due_at = ?, attempts = attempts + 1 WHERE key = ?", [due.timeIntervalSince1970, id])
    }

    /// A change that went through, or that can't: it no longer waits. With
    /// `text`, only if it is still that edit (not one made again meanwhile).
    public func settle(_ id: String, text: String? = nil) {
        if let text {
            try? run("DELETE FROM pending WHERE key = ? AND action = 'edit' AND text = ?", [id, text])
        } else {
            try? run("DELETE FROM pending WHERE key = ?", [id])
        }
    }

    /// An edit still waiting now starts from `updatedAt` (an earlier edit from here made that change).
    public func rebaseEdit(_ id: String, from updatedAt: Double) {
        try? run("UPDATE pending SET base_updated_at = ? WHERE key = ? AND action = 'edit'", [updatedAt, id])
    }

    /// Signing out: nothing of the account stays on the phone.
    public func clear() {
        try? exec("DELETE FROM items; DELETE FROM sync_state; DELETE FROM pending;")
    }

    // MARK: SQLite

    /// A row whose delete is waiting is already gone as far as the lists go.
    private static let notDeleting = "items.key NOT IN (SELECT key FROM pending WHERE action = 'delete')"
    /// An edit made here shows until the account has it.
    private static let edits = "LEFT JOIN pending AS edit ON edit.key = items.key AND edit.action = 'edit'"

    private static let columns = [
        "items.key", "items.remote_id", "items.client_id", "items.is_session", "items.kind", "COALESCE(edit.title, items.title)",
        "items.preview", "COALESCE(edit.text, items.body)", "items.content_type", "items.duration_sec", "items.created_at",
        "items.updated_at", "items.has_thumb", "items.device_name", "items.this_device", "items.source", "items.meeting",
    ].joined(separator: ", ")

    private func rows(_ sql: String, _ values: [Any?]) -> [LibraryRow] {
        var out: [LibraryRow] = []
        try? query(sql, values) { row in
            guard let key = Self.text(row, 0), let remoteId = Self.text(row, 1),
                  let kind = Self.text(row, 4).flatMap(LibraryRow.Kind.init(rawValue:)) else { return }
            out.append(LibraryRow(
                id: key,
                remoteId: remoteId,
                clientId: Self.text(row, 2),
                isSession: sqlite3_column_int(row, 3) != 0,
                kind: kind,
                title: Self.text(row, 5) ?? "",
                preview: Self.text(row, 6),
                body: Self.text(row, 7),
                contentType: Self.text(row, 8),
                durationSec: sqlite3_column_type(row, 9) == SQLITE_NULL ? nil : sqlite3_column_double(row, 9),
                createdAt: sqlite3_column_double(row, 10),
                updatedAt: sqlite3_column_double(row, 11),
                hasThumb: sqlite3_column_int(row, 12) != 0,
                deviceName: Self.text(row, 13),
                thisDevice: sqlite3_column_int(row, 14) != 0,
                source: Self.text(row, 15),
                meeting: sqlite3_column_int(row, 16) != 0
            ))
        }
        return out
    }

    private static func text(_ row: OpaquePointer?, _ column: Int32) -> String? {
        sqlite3_column_text(row, column).map { String(cString: $0) }
    }

    private func transaction(_ work: () throws -> Void) throws {
        try lock.withLock {
            try execUnlocked("BEGIN IMMEDIATE")
            do {
                try work()
                try execUnlocked("COMMIT")
            } catch {
                try? execUnlocked("ROLLBACK")
                throw error
            }
        }
    }

    private func exec(_ sql: String) throws {
        try lock.withLock { try execUnlocked(sql) }
    }

    private func execUnlocked(_ sql: String) throws {
        guard sqlite3_exec(db, sql, nil, nil, nil) == SQLITE_OK else { throw failure() }
    }

    /// Runs a statement that returns nothing.
    private func run(_ sql: String, _ values: [Any?] = []) throws {
        try lock.withLock { try step(sql, values) { _ in } }
    }

    private func query(_ sql: String, _ values: [Any?] = [], each: (OpaquePointer?) -> Void) throws {
        try lock.withLock { try step(sql, values, each: each) }
    }

    private func step(_ sql: String, _ values: [Any?], each: (OpaquePointer?) -> Void) throws {
        var statement: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &statement, nil) == SQLITE_OK else { throw failure() }
        defer { sqlite3_finalize(statement) }
        // SQLite copies what it is given, so the Swift values need not outlive the call.
        let copy = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
        for (offset, value) in values.enumerated() {
            let index = Int32(offset + 1)
            switch value {
            case nil: sqlite3_bind_null(statement, index)
            case let value as String: sqlite3_bind_text(statement, index, value, -1, copy)
            case let value as Bool: sqlite3_bind_int(statement, index, value ? 1 : 0)
            case let value as Int: sqlite3_bind_int64(statement, index, Int64(value))
            case let value as Double: sqlite3_bind_double(statement, index, value)
            default: throw LibraryError(message: "can't bind \(type(of: value))")
            }
        }
        while true {
            switch sqlite3_step(statement) {
            case SQLITE_ROW: each(statement)
            case SQLITE_DONE: return
            default: throw failure()
            }
        }
    }

    private func failure() -> LibraryError {
        LibraryError(message: String(cString: sqlite3_errmsg(db)))
    }
}
