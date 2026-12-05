import Foundation

/// Brings the account's changes into the library on this phone, and lets go of
/// outbox items the account now has.
public actor LibrarySync {
    private let library: LibraryStore
    private let outbox: OutboxStore
    private let api: EavesyAPI
    private let media: MediaCache
    private var running = false
    private var again = false

    public init(library: LibraryStore, outbox: OutboxStore, api: EavesyAPI, media: MediaCache) {
        self.library = library
        self.outbox = outbox
        self.api = api
        self.media = media
    }

    /// Reads the change feed from where it stopped until there is no more.
    /// Calls made while one is running fold into a single follow-up pass.
    /// Returns whether anything on the phone changed.
    @discardableResult
    public func pull() async throws -> Bool {
        if running {
            again = true
            return false
        }
        running = true
        defer { running = false }
        var changed = false
        repeat {
            again = false
            // A phone that has never synced shows the newest things at once,
            // then reads the whole feed (oldest change first) behind them.
            if library.cursor == nil, library.count == 0 { changed = (try await seed()) || changed }
            while true {
                let from = library.cursor
                let page = try await api.changes(cursor: from)
                for removed in try library.apply(page.items, cursor: page.cursor) { media.remove(removed) }
                changed = changed || !page.items.isEmpty
                // A server that says "more" without moving on would be asked forever.
                guard page.more, page.cursor != from else { break }
            }
            changed = prune() || changed
        } while again
        return changed
    }

    /// The newest hundred recordings and captures, through the list routes.
    /// The feed fills in the rest and corrects these as it reaches them.
    private func seed() async throws -> Bool {
        async let sessions = api.sessions()
        async let captures = api.captures()
        var rows: [LibraryChange] = []
        for session in try await sessions {
            rows.append(LibraryChange(type: "session", id: session.id, clientId: nil, kind: "recording", title: session.title, preview: nil,
                                      contentType: nil, bytes: nil, durationSec: session.durationSec, createdAt: session.startedAt, updatedAt: 0,
                                      deletedAt: nil, hasThumb: nil, deviceName: session.deviceName, thisDevice: session.thisDevice, source: session.source))
        }
        for capture in try await captures {
            rows.append(LibraryChange(type: "capture", id: capture.id, clientId: capture.clientCaptureId, kind: capture.kind, title: capture.title,
                                      preview: capture.transcript.map { String($0.prefix(300)) }, contentType: capture.contentType, bytes: capture.bytes,
                                      durationSec: nil, createdAt: capture.createdAt, updatedAt: 0, deletedAt: nil, hasThumb: nil,
                                      deviceName: capture.deviceName, thisDevice: nil, source: nil))
        }
        try library.seed(rows)
        return !rows.isEmpty
    }

    /// An outbox item the account has is no longer this phone's to keep: its
    /// row is the library's, its picture moves to the cache, its folder goes.
    /// So the outbox only ever holds unfinished work.
    private func prune() -> Bool {
        let done = outbox.items.filter { $0.state == .synced }
        guard !done.isEmpty else { return false }
        let known = library.known(clientIds: done.map(\.id.uuidString))
        var pruned = false
        for item in done where known.contains(item.id.uuidString.lowercased()) {
            guard let row = library.item(clientId: item.id.uuidString) else { continue }
            switch item.kind {
            case .note:
                if let text = item.text { library.setBody(text, for: row.id) }
            case .photo, .screenshot:
                if let file = outbox.fileURL(item) {
                    if !media.has(media.thumbURL(row.id)), let thumb = ImageEncoder.thumbnail(of: file) { media.write(thumb, to: media.thumbURL(row.id)) }
                    media.adopt(file, asOriginalOf: row.id)
                }
            case .recording:
                break
            }
            outbox.remove(item.id)
            pruned = true
        }
        if pruned { media.trim() }
        return pruned
    }
}
