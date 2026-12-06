import Foundation

/// One line of a conversation with Eavesy.
public struct AskMessage: Sendable, Equatable, Identifiable {
    public enum Role: String, Sendable { case user, assistant }

    public let id: UUID
    public let role: Role
    public let text: String

    public init(id: UUID = UUID(), role: Role, text: String) {
        self.id = id
        self.role = role
        self.text = text
    }
}

/// What goes to the server for a question. The server owns the prompt and
/// runs the library tools itself; the phone sends only the conversation.
public enum Ask {
    /// The server's limits (web/src/server/assistant.ts and meetings/$id/chat.ts).
    static let turnMessages = 40
    static let meetingMessages = 40
    static let textChars = 8_000

    /// The end of the thread that fits, starting at a question.
    static func window(_ thread: [AskMessage], limit: Int) -> [AskMessage] {
        var kept = Array(thread.suffix(limit))
        while let first = kept.first, first.role != .user { kept.removeFirst() }
        return kept
    }

    static func turnBody(_ thread: [AskMessage], now: Date, timeZone: TimeZone) -> [String: Any] {
        [
            // Tells the server this is the iPhone app: the library tools and nothing of a Mac's.
            "features": ["phone"],
            "clock": [
                "nowMs": Int(now.timeIntervalSince1970 * 1000),
                "tzOffsetMin": timeZone.secondsFromGMT(for: now) / 60,
                "tzName": timeZone.identifier,
            ],
            "messages": window(thread, limit: turnMessages).map { message in
                ["role": message.role.rawValue, "content": [["type": "text", "text": String(message.text.prefix(textChars))]]]
            },
        ]
    }

    static func meetingBody(_ thread: [AskMessage]) -> [String: Any] {
        ["messages": window(thread, limit: meetingMessages).map { ["role": $0.role.rawValue, "content": String($0.text.prefix(textChars))] }]
    }
}
