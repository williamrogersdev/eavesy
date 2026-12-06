import Foundation

/// Keeps something shared from another app (the share sheet, a shortcut) in
/// the outbox, the same way wherever it arrives.
///
/// A PNG is almost always a screenshot and is kept exactly as it is (its text
/// has to stay sharp). A GIF, a WebP or a small JPEG with no place in it is
/// kept as it is too; any other picture is sized and made a JPEG
/// (`ImageEncoder`).
public enum SharedCapture {
    public enum Failure: Error, Equatable {
        /// Not a picture, and never will be.
        case notAnImage
        /// A picture that couldn't be sized just now.
        case unreadable
    }

    /// From a file: copied or sized from disk, never read whole into memory.
    @discardableResult
    public static func keepImage(file: URL, in store: OutboxStore, at date: Date = Date()) throws -> OutboxItem {
        guard let kept = ImageEncoder.photo(fromFile: file) else {
            throw ImageEncoder.isImage(file: file) ? Failure.unreadable : Failure.notAnImage
        }
        switch kept {
        case .original(let type):
            return try store.addImage(file: file, contentType: type, kind: type == "image/png" ? .screenshot : .photo, at: date)
        case .made(let bytes, let type):
            return try store.addImage(bytes, contentType: type, kind: .photo, at: date)
        }
    }

    /// From bytes already in memory.
    @discardableResult
    public static func keepImage(_ data: Data, in store: OutboxStore, at date: Date = Date()) throws -> OutboxItem {
        if ImageBytes.contentType(data) == "image/png" { return try store.addImage(data, contentType: "image/png", kind: .screenshot, at: date) }
        guard let bytes = ImageEncoder.photo(from: data) else {
            throw ImageEncoder.isImage(data) ? Failure.unreadable : Failure.notAnImage
        }
        return try store.addImage(bytes, contentType: ImageBytes.contentType(bytes), kind: .photo, at: date)
    }

    @discardableResult
    public static func keepText(_ text: String, in store: OutboxStore, at date: Date = Date()) throws -> OutboxItem? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        return try store.addNote(trimmed, at: date)
    }
}
