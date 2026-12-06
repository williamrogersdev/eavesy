import Foundation

/// A recording's audio as a player sees it: one file, or one file per minute
/// played one after another. Maps a time in the whole recording to a file and
/// a time within it, so scrubbing works the same either way.
public struct AudioTimeline: Sendable, Equatable {
    public struct Part: Decodable, Sendable, Equatable {
        public var index: Int
        public var offsetMs: Int
        public var durationMs: Int

        public init(index: Int, offsetMs: Int, durationMs: Int) {
            self.index = index
            self.offsetMs = offsetMs
            self.durationMs = durationMs
        }
    }

    /// The recording has one file; `parts` is then empty.
    public var whole: Bool
    /// The minutes, in order, when it hasn't.
    public var parts: [Part]

    public init(whole: Bool, parts: [Part]) {
        self.whole = whole
        self.parts = parts.sorted { $0.index < $1.index }
    }

    /// Nothing to play.
    public var isEmpty: Bool { !whole && parts.isEmpty }

    /// The length the parts add up to, in seconds (nil for one file: the file says).
    public var duration: Double? {
        guard let last = parts.last else { return nil }
        return Double(last.offsetMs + last.durationMs) / 1_000
    }

    /// Which part holds `seconds` into the recording, and how far into it.
    /// A time past the end is the end of the last part.
    public func locate(_ seconds: Double) -> (position: Int, within: Double) {
        guard !parts.isEmpty else { return (0, max(seconds, 0)) }
        let ms = max(seconds, 0) * 1_000
        for (position, part) in parts.enumerated().reversed() where Double(part.offsetMs) <= ms {
            return (position, min(ms - Double(part.offsetMs), Double(part.durationMs)) / 1_000)
        }
        return (0, 0)
    }

    /// The time in the whole recording of `within` seconds into the part at `position`.
    public func time(position: Int, within: Double) -> Double {
        guard parts.indices.contains(position) else { return within }
        return Double(parts[position].offsetMs) / 1_000 + within
    }
}
