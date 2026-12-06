import Foundation

/// Pictures this phone can show without asking the account again: a small
/// one per item for the list, and originals it has already had. Everything
/// here can be thrown away: the account has it all.
public struct MediaCache: Sendable {
    public let root: URL

    public init(root: URL) {
        self.root = root
        for folder in ["thumbs", "originals"] {
            try? FileManager.default.createDirectory(at: root.appendingPathComponent(folder, isDirectory: true), withIntermediateDirectories: true)
        }
    }

    /// `key` is a library item's id (`capture:<id>`).
    public func thumbURL(_ key: String) -> URL {
        root.appendingPathComponent("thumbs/\(Self.fileName(key)).jpg")
    }

    public func originalURL(_ key: String) -> URL {
        root.appendingPathComponent("originals/\(Self.fileName(key))")
    }

    public func has(_ url: URL) -> Bool {
        FileManager.default.fileExists(atPath: url.path)
    }

    public func write(_ data: Data, to url: URL) {
        try? data.write(to: url, options: .atomic)
    }

    /// Takes a file the outbox no longer needs as the item's original.
    public func adopt(_ file: URL, asOriginalOf key: String) {
        let target = originalURL(key)
        try? FileManager.default.removeItem(at: target)
        try? FileManager.default.moveItem(at: file, to: target)
    }

    public func remove(_ key: String) {
        try? FileManager.default.removeItem(at: thumbURL(key))
        try? FileManager.default.removeItem(at: originalURL(key))
    }

    /// Drops the originals opened longest ago until they fit in `limit` bytes.
    /// Thumbnails are small and stay.
    public func trim(limit: Int = 500 * 1024 * 1024) {
        let folder = root.appendingPathComponent("originals", isDirectory: true)
        let keys: [URLResourceKey] = [.fileSizeKey, .contentModificationDateKey]
        let files = (try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: keys)) ?? []
        var sized = files.compactMap { file -> (URL, Int, Date)? in
            guard let values = try? file.resourceValues(forKeys: Set(keys)), let size = values.fileSize else { return nil }
            return (file, size, values.contentModificationDate ?? .distantPast)
        }
        var total = sized.reduce(0) { $0 + $1.1 }
        sized.sort { $0.2 < $1.2 }
        for (file, size, _) in sized where total > limit {
            try? FileManager.default.removeItem(at: file)
            total -= size
        }
    }

    public func clear() {
        for folder in ["thumbs", "originals"] {
            let url = root.appendingPathComponent(folder, isDirectory: true)
            try? FileManager.default.removeItem(at: url)
            try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        }
    }

    static func fileName(_ key: String) -> String {
        String(key.map { $0.isLetter || $0.isNumber || $0 == "-" ? $0 : "_" })
    }
}
