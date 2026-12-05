import Foundation

public struct PairingStart: Decodable, Sendable {
    public let code: String
    public let verificationUrl: URL
    public let expiresInSec: Int
}

public struct Account: Codable, Sendable, Equatable {
    public let email: String?
    public let name: String?
}

/// A note or image in the account, from any device.
public struct RemoteCapture: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let kind: String
    public let clientCaptureId: String?
    public let title: String
    public let contentType: String
    public let bytes: Int
    /// Text found in an image. Always nil for a note: its text is its content.
    public let transcript: String?
    public let createdAt: Double
    public let deviceName: String?
}

/// A finished recording in the account, from any device.
public struct RemoteSession: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let title: String?
    public let startedAt: Double
    public let durationSec: Double?
    public let source: String?
    public let deviceName: String?
    public let thisDevice: Bool?
}

public struct SessionResult: Decodable, Sendable {
    public struct Line: Decodable, Sendable {
        public let startMs: Int
        public let text: String
        public let speaker: String?
    }

    /// Something someone took on in a meeting.
    public struct ActionItem: Sendable, Equatable {
        public let text: String
        public let owner: String?
        public let due: String?
    }

    /// What the cloud made of a recording. The lists arrive as JSON text.
    public struct Summary: Decodable, Sendable {
        public let tldr: String?
        public let decisionsJson: String?
        public let actionItemsJson: String?
        public let followUpsJson: String?
        public let openQuestionsJson: String?

        public var overview: String { (tldr ?? "").trimmingCharacters(in: .whitespacesAndNewlines) }
        public var decisions: [String] { Self.texts(decisionsJson) }
        public var followUps: [String] { Self.texts(followUpsJson) }
        public var openQuestions: [String] { Self.texts(openQuestionsJson) }

        public var actionItems: [ActionItem] {
            Self.entries(actionItemsJson).compactMap { entry in
                if let text = Self.clean(entry as? String) { return ActionItem(text: text, owner: nil, due: nil) }
                guard let fields = entry as? [String: Any], let text = Self.clean(fields["text"] as? String ?? fields["title"] as? String) else { return nil }
                return ActionItem(text: text, owner: Self.clean(fields["owner"] as? String), due: Self.clean(fields["due"] as? String))
            }
        }

        public var isEmpty: Bool {
            overview.isEmpty && decisions.isEmpty && actionItems.isEmpty && followUps.isEmpty && openQuestions.isEmpty
        }

        private static func texts(_ json: String?) -> [String] {
            entries(json).compactMap { entry in
                clean(entry as? String) ?? clean((entry as? [String: Any])?["text"] as? String)
            }
        }

        /// Text the server could not have written (not a list) is no entries, not an error.
        private static func entries(_ json: String?) -> [Any] {
            guard let data = json?.data(using: .utf8) else { return [] }
            return (try? JSONSerialization.jsonObject(with: data) as? [Any]) ?? []
        }

        private static func clean(_ text: String?) -> String? {
            guard let trimmed = text?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else { return nil }
            return trimmed
        }
    }

    public let meetingId: String
    /// recording | queued | uploading | processing | complete | failed
    public let status: String
    public let title: String?
    public let transcriptReady: Bool
    public let transcript: [Line]
    public let summary: Summary?
    /// The summary as the user rewrote it on another device, when they did.
    public let summaryOverrideMd: String?
    /// What the user typed alongside the recording.
    public let notesMd: String?

    public var isFinal: Bool { status == "complete" || status == "failed" }

    /// Who spoke, in the order they first did.
    public var speakers: [String] {
        var seen = Set<String>()
        return transcript.compactMap(\.speaker).filter { seen.insert($0).inserted }
    }
}

/// A meeting in the user's calendar.
public struct CalendarEvent: Decodable, Sendable, Identifiable, Equatable {
    public let id: String
    public let title: String
    public let startsAt: Date
    public let endsAt: Date
    public let platform: String?
    public let people: Int
    /// A recording is already linked to it.
    public let recorded: Bool

    public init(id: String, title: String, startsAt: Date, endsAt: Date, platform: String? = nil, people: Int = 0, recorded: Bool = false) {
        self.id = id
        self.title = title
        self.startsAt = startsAt
        self.endsAt = endsAt
        self.platform = platform
        self.people = people
        self.recorded = recorded
    }

    private enum Keys: String, CodingKey { case id, title, startsAt, endsAt, platform, attendees, recorded }
    private struct Anyone: Decodable {}

    public init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: Keys.self)
        id = try fields.decode(String.self, forKey: .id)
        let name = (try? fields.decodeIfPresent(String.self, forKey: .title))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        title = name.isEmpty ? "Meeting" : name
        startsAt = Date(timeIntervalSince1970: try fields.decode(Double.self, forKey: .startsAt) / 1000)
        endsAt = Date(timeIntervalSince1970: try fields.decode(Double.self, forKey: .endsAt) / 1000)
        platform = try? fields.decodeIfPresent(String.self, forKey: .platform)
        people = (try? fields.decodeIfPresent([Anyone].self, forKey: .attendees))?.count ?? 0
        recorded = (try? fields.decodeIfPresent(Bool.self, forKey: .recorded)) ?? false
    }
}

/// The meeting under way and the ones ahead, from the calendars the account has connected.
public struct CalendarNow: Decodable, Sendable, Equatable {
    public let connected: Bool
    public let current: CalendarEvent?
    public let next: CalendarEvent?

    public init(connected: Bool, current: CalendarEvent?, next: CalendarEvent?) {
        self.connected = connected
        self.current = current
        self.next = next
    }

    /// How long before a meeting starts it is worth offering.
    public static let lead: TimeInterval = 30 * 60

    /// The meeting to offer to record at `now`: the one under way, else one about to start.
    public func upNext(at now: Date = Date()) -> CalendarEvent? {
        if let current, current.endsAt > now { return current }
        if let next, next.startsAt.timeIntervalSince(now) <= Self.lead, next.endsAt > now { return next }
        return nil
    }
}
