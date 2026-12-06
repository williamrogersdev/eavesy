import Foundation

/// Sends the edits and deletes made on this phone to the account. Each waits
/// in the library (`pending`) until the server has it, so being offline or
/// closing the app loses none; a delete also waits out its undo window first.
public actor LibraryWriter {
    /// What became of a change, when the user has to be told.
    public enum Outcome: Sendable, Equatable {
        /// The note changed elsewhere (or went) after the edit began. Both
        /// texts are kept: the account's as it is, the edit as a new note.
        case keptBoth(title: String)
        /// The account refused it; the row is back as it was.
        case refused(title: String, message: String)
    }

    /// How long a delete waits for Undo before it is sent.
    public static let undoWindow: TimeInterval = 5

    private let library: LibraryStore
    private let outbox: OutboxStore
    private let api: EavesyAPI
    private let media: MediaCache
    private let now: @Sendable () -> Date
    private var running = false
    private var again = false

    public init(library: LibraryStore, outbox: OutboxStore, api: EavesyAPI, media: MediaCache, now: @escaping @Sendable () -> Date = { Date() }) {
        self.library = library
        self.outbox = outbox
        self.api = api
        self.media = media
        self.now = now
    }

    /// Hides `row` now and deletes it from the account once the undo window has passed.
    public nonisolated func delete(_ row: LibraryRow) {
        library.queueDelete(row.id, due: now().addingTimeInterval(Self.undoWindow))
    }

    /// Brings a deleted row back. False when it has already gone to the account.
    @discardableResult
    public nonisolated func undoDelete(_ id: String) -> Bool {
        library.undoDelete(id)
    }

    /// Shows a note's new text at once and sends it on the next `flush`.
    public nonisolated func edit(_ row: LibraryRow, text: String) {
        library.queueEdit(row.id, text: text, title: OutboxStore.noteTitle(text), from: row.updatedAt, due: now())
    }

    /// Sends every change that is due. Calls made while one is running fold
    /// into a single follow-up pass. Throws only `.unauthorized`.
    public func flush() async throws -> [Outcome] {
        if running {
            again = true
            return []
        }
        running = true
        defer { running = false }
        var outcomes: [Outcome] = []
        repeat {
            again = false
            for change in library.pending where change.due <= now() {
                do {
                    if let outcome = try await send(change) { outcomes.append(outcome) }
                } catch APIError.unauthorized {
                    throw APIError.unauthorized
                } catch let error as APIError where error.isPermanent {
                    // Not one a retry can fix: the row goes back to how the account has it.
                    library.settle(change.key)
                    if change.action == .edit { library.forgetBody(change.key) }
                    outcomes.append(.refused(title: change.itemTitle ?? "That", message: SyncEngine.describe(error)))
                } catch {
                    library.postpone(change.key, to: now().addingTimeInterval(SyncEngine.backoff(change.attempts + 1)))
                }
            }
        } while again
        return outcomes
    }

    /// When the next change is due, if one waits.
    public nonisolated func nextDue() -> Date? {
        library.pending.map(\.due).min()
    }

    private func send(_ change: PendingChange) async throws -> Outcome? {
        switch change.action {
        case .delete:
            do {
                if change.isSession {
                    try await api.deleteRecording(id: change.remoteId)
                } else {
                    try await api.deleteCapture(id: change.remoteId)
                }
            } catch APIError.http(404, _) {
                // Already gone from the account: that is what was asked.
            }
            library.settle(change.key)
            library.remove(change.key)
            media.remove(change.key)
            return nil
        case .edit:
            guard let text = change.text, let base = change.baseUpdatedAt, let clientId = change.clientId else {
                library.settle(change.key)
                return nil
            }
            let title = change.title ?? OutboxStore.noteTitle(text)
            do {
                let updatedAt = try await api.replaceNote(clientId: clientId, text: text, title: title, ifUpdatedAt: base)
                // Made again while this one was on its way: that one still goes,
                // now starting from the change this one just made.
                library.settle(change.key, text: text)
                library.rebaseEdit(change.key, from: updatedAt)
                library.saved(change.key, body: text, title: title, updatedAt: updatedAt)
                return nil
            } catch APIError.http(let status, _) where status == 409 || status == 404 {
                // Changed on another device since (409), or deleted there (404):
                // neither copy is lost. The account's stays; this one becomes a new note.
                try outbox.addNote(text, at: now())
                library.settle(change.key)
                library.forgetBody(change.key)
                return .keptBoth(title: title)
            }
        }
    }
}
