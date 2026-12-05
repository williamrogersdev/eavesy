import Foundation

/// Something a meeting left someone to do, as the account wrote it down.
public struct TodoItem: Decodable, Sendable, Equatable, Identifiable {
    public let meetingId: String
    public let meetingTitle: String
    public let startedAt: Date?
    /// Who recorded the meeting, when it was a teammate.
    public let recordedBy: String?
    public let text: String
    public let owner: String?
    public let due: String?

    public var id: String { "\(meetingId)|\(text)" }

    private enum Keys: String, CodingKey {
        case meetingId = "meeting_id", meetingTitle = "meeting_title", startedAt = "started_at", recordedBy = "recorded_by", text, owner, due
    }

    public init(meetingId: String, meetingTitle: String, startedAt: Date? = nil, recordedBy: String? = nil, text: String, owner: String? = nil, due: String? = nil) {
        self.meetingId = meetingId
        self.meetingTitle = meetingTitle
        self.startedAt = startedAt
        self.recordedBy = recordedBy
        self.text = text
        self.owner = owner
        self.due = due
    }

    public init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: Keys.self)
        meetingId = try fields.decode(String.self, forKey: .meetingId)
        text = try fields.decode(String.self, forKey: .text)
        meetingTitle = (try? fields.decode(String.self, forKey: .meetingTitle)) ?? "Meeting"
        startedAt = (try? fields.decode(String.self, forKey: .startedAt)).flatMap(Todo.date)
        recordedBy = try? fields.decode(String.self, forKey: .recordedBy)
        owner = try? fields.decode(String.self, forKey: .owner)
        due = try? fields.decode(String.self, forKey: .due)
    }

    /// "Sam · by Friday", or nil when the meeting named neither.
    public var detail: String? {
        let parts = [owner, due.map { "by \($0)" }].compactMap { $0 }.filter { !$0.isEmpty }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }
}

/// The open items of one meeting, in the order the meeting left them.
public struct TodoGroup: Sendable, Equatable, Identifiable {
    public let meetingId: String
    public let title: String
    public let date: Date?
    public let recordedBy: String?
    public var items: [TodoItem]

    public var id: String { meetingId }
}

public enum Todo {
    /// What the account is asked for: everything still open, newest meeting first.
    public static func body(limit: Int = 50) -> [String: Any] {
        ["action": "action_items", "status": "open", "limit": min(max(limit, 1), 50)]
    }

    /// One group per meeting, kept in the order the meetings came (newest first).
    /// The same line twice in one meeting is shown once.
    public static func groups(_ items: [TodoItem]) -> [TodoGroup] {
        var order: [String] = []
        var byMeeting: [String: TodoGroup] = [:]
        for item in items {
            if byMeeting[item.meetingId] == nil {
                order.append(item.meetingId)
                byMeeting[item.meetingId] = TodoGroup(meetingId: item.meetingId, title: item.meetingTitle, date: item.startedAt, recordedBy: item.recordedBy, items: [])
            }
            if byMeeting[item.meetingId]?.items.contains(where: { $0.text == item.text }) == false {
                byMeeting[item.meetingId]?.items.append(item)
            }
        }
        return order.compactMap { byMeeting[$0] }
    }

    /// The account writes times as ISO 8601, with or without fractions of a second.
    static func date(_ text: String) -> Date? {
        let withFractions = ISO8601DateFormatter()
        withFractions.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return withFractions.date(from: text) ?? ISO8601DateFormatter().date(from: text)
    }
}
