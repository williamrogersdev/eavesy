import Foundation
import UIKit

/// An account with a few days of use in it, answered from memory: what the
/// smoke test drives the app against, and what the App Store screenshots show.
/// The routes and shapes are the ones in `EavesyKit/API.swift`; when one of
/// those changes, this changes with it or the smoke test fails.
final class DemoAccount: @unchecked Sendable {
    static let token = "demo-device-token"

    private let lock = NSLock()
    private let now = Date()
    /// Notes and pictures the app sent during the test, as feed rows.
    private var uploaded: [[String: Any]] = []
    /// Every request path the app made, for the test to check.
    private var seen: [String] = []

    var requests: [String] { lock.withLock { seen } }
    /// The titles of what the app sent and the account kept.
    var keptTitles: [String] { lock.withLock { uploaded.compactMap { $0["title"] as? String } } }
    /// How many times the feed has handed a kept capture back to the app.
    var keptServed: Int { lock.withLock { served } }
    private var served = 0

    func answer(_ request: StubRequest) -> StubResponse {
        lock.withLock { seen.append("\(request.method) \(request.path)") }
        if request.headers["authorization"] != "Bearer \(Self.token)" { return .json(["error": "unauthorized"], status: 401) }
        let parts = request.path.split(separator: "/").map(String.init)
        switch (request.method, request.path) {
        case ("GET", "/api/devices/me"):
            return .json(["email": "sam@example.com", "name": "Sam Rivera"])
        case ("GET", "/api/sessions"), ("GET", "/api/devices/captures"):
            // The first sync's shortcut. Empty, so everything comes through the feed below.
            return .json(["items": []])
        case ("GET", "/api/devices/changes"):
            return changes(after: request.query["cursor"])
        case ("GET", "/api/calendar-events"):
            return .json(["connected": true, "next": [
                "id": "event-1", "title": "Design review", "platform": "meet", "recorded": false,
                "startsAt": ms(now.addingTimeInterval(10 * 60)), "endsAt": ms(now.addingTimeInterval(55 * 60)),
                "attendees": [[:], [:], [:], [:]],
            ] as [String: Any]])
        case ("POST", "/api/assistant/library"):
            return .json(["data": ["items": Self.todo.map { item in
                var row = ["meeting_id": "meeting-1", "meeting_title": "Weekly planning", "started_at": ISO8601DateFormatter().string(from: now.addingTimeInterval(-3 * 3600)),
                           "text": item.0, "owner": item.1]
                if let due = item.2 { row["due"] = due }
                return row
            }]])
        case ("POST", "/api/assistant/turn"):
            return .json(["content": [["type": "text", "text": Self.answer]]])
        case ("POST", "/api/devices/captures"):
            return keep(request)
        default:
            break
        }
        if request.method == "GET", parts.count == 4, parts[1] == "sessions", parts[3] == "result" { return .json(Self.result(parts[2])) }
        if request.method == "POST", parts.count == 4, parts[1] == "meetings", parts[3] == "chat" { return .json(["reply": Self.answer]) }
        if request.method == "GET", parts.count == 4, parts[2] == "captures" {
            if parts[3] == "picture-1" { return StubResponse(contentType: "image/jpeg", body: Self.whiteboard) }
            if let note = Self.notes[parts[3]] { return StubResponse(contentType: "text/markdown", body: Data(note.utf8)) }
        }
        if request.method == "PUT", parts.count == 5, parts[2] == "captures" { return .json(["ok": true]) }
        // The live socket and recorded audio: the app carries on without them.
        return .notFound
    }

    private func ms(_ date: Date) -> Double { (date.timeIntervalSince1970 * 1000).rounded() }

    /// The whole account at first, then only what the app has sent since.
    private func changes(after cursor: String?) -> StubResponse {
        let sent = lock.withLock { uploaded }
        let from = Int(cursor ?? "") ?? -1
        let rows = from < 0 ? library + sent : Array(sent.dropFirst(from))
        if !sent.isEmpty, from < sent.count { lock.withLock { served += 1 } }
        return .json(["items": rows, "cursor": String(sent.count), "more": false])
    }

    private func keep(_ request: StubRequest) -> StubResponse {
        let clientId = request.headers["x-client-capture-id"] ?? UUID().uuidString.lowercased()
        let contentType = request.headers["content-type"] ?? "text/markdown"
        let note = contentType.hasPrefix("text/")
        let id = "sent-\(clientId)"
        let row: [String: Any] = [
            "type": "capture", "id": id, "clientId": clientId, "kind": note ? "note" : "photo",
            "title": request.headers["x-title"]?.removingPercentEncoding ?? "Note",
            "preview": note ? String(decoding: request.body.prefix(300), as: UTF8.self) : "",
            "contentType": contentType, "bytes": request.body.count,
            "createdAt": Double(request.headers["x-captured-at"] ?? "") ?? ms(Date()), "updatedAt": ms(Date()),
            "hasThumb": false, "deviceName": "iPhone", "thisDevice": true,
        ]
        lock.withLock { if !uploaded.contains(where: { $0["id"] as? String == id }) { uploaded.append(row) } }
        return .json(["id": id], status: 201)
    }

    private var library: [[String: Any]] {
        func row(_ type: String, _ id: String, _ kind: String, _ title: String, hoursAgo: Double, preview: String? = nil, minutes: Double? = nil,
                 device: String = "iPhone", meeting: Bool = false, thumb: Bool = false) -> [String: Any] {
            var row: [String: Any] = [
                "type": type, "id": id, "kind": kind, "title": title, "createdAt": ms(now.addingTimeInterval(-hoursAgo * 3600)),
                "updatedAt": ms(now.addingTimeInterval(-hoursAgo * 3600)), "hasThumb": thumb, "deviceName": device, "thisDevice": device == "iPhone",
            ]
            if let preview { row["preview"] = preview }
            if let minutes { row["durationSec"] = minutes * 60 }
            if meeting { row["meeting"] = true }
            if type == "capture" { row["contentType"] = kind == "note" ? "text/markdown" : "image/jpeg" }
            return row
        }
        return [
            row("session", "meeting-1", "recording", "Weekly planning", hoursAgo: 3, preview: "Launch moves to the 14th. Priya owns the pricing page.", minutes: 42, device: "MacBook Pro", meeting: true),
            row("capture", "note-1", "note", "Questions for the landlord", hoursAgo: 5, preview: Self.notes["note-1"]),
            row("capture", "picture-1", "photo", "Whiteboard", hoursAgo: 26, preview: "Q3 roadmap  Search  Sharing  Offline", thumb: true),
            row("session", "voice-1", "recording", "Idea for the onboarding flow", hoursAgo: 28, preview: "What if the first screen was the recorder itself.", minutes: 2),
            row("session", "meeting-2", "recording", "Call with Northwind", hoursAgo: 50, preview: "They want a pilot with twenty seats from March.", minutes: 31, meeting: true),
            row("capture", "note-2", "note", "Books to read", hoursAgo: 74, preview: Self.notes["note-2"], device: "MacBook Pro"),
        ]
    }

    private static let notes = [
        "note-1": "Questions for the landlord\n\n- Is the heating included?\n- Can we repaint the hallway?\n- When does the lease renew?",
        "note-2": "Books to read\n\n- The Design of Everyday Things\n- Thinking in Systems\n- A Pattern Language",
    ]

    private static let todo = [
        ("Send the revised launch plan", "Sam", "Friday"),
        ("Draft the pricing page", "Priya", "next week"),
        ("Book the user interviews", "Sam", nil as String?),
    ]

    private static let answer = "In Weekly planning you agreed to move the launch to the 14th. Priya is drafting the pricing page, and you owe the team the revised launch plan by Friday."

    private static func result(_ id: String) -> [String: Any] {
        let lines = [
            ("Sam", "Let's start with the launch date. Are we still on for the 7th?"),
            ("Priya", "I'd rather take another week. The pricing page isn't ready."),
            ("Sam", "Fine by me. The 14th, then. I'll send the revised plan by Friday."),
            ("Jonas", "I can book the user interviews in the meantime."),
        ]
        return [
            "meetingId": id, "status": "complete", "title": "Weekly planning", "transcriptReady": true,
            "transcript": lines.enumerated().map { ["startMs": $0.offset * 9_000, "speaker": $0.element.0, "text": $0.element.1] },
            "summary": [
                "tldr": "The launch moves from the 7th to the 14th so the pricing page can be finished first.",
                "decisionsJson": #"["Launch on the 14th","Pricing page ships before launch"]"#,
                "actionItemsJson": #"[{"text":"Send the revised launch plan","owner":"Sam","due":"Friday"},{"text":"Draft the pricing page","owner":"Priya"}]"#,
                "followUpsJson": #"["Check interview slots with Jonas"]"#,
                "openQuestionsJson": #"["Do we announce the new date publicly?"]"#,
            ],
        ]
    }

    /// A drawn whiteboard, so the list has a picture in it without a file in the repository.
    private static let whiteboard: Data = {
        let size = CGSize(width: 640, height: 480)
        return UIGraphicsImageRenderer(size: size).jpegData(withCompressionQuality: 0.8) { context in
            UIColor(white: 0.97, alpha: 1).setFill()
            context.fill(CGRect(origin: .zero, size: size))
            let ink: [NSAttributedString.Key: Any] = [.font: UIFont(name: "Noteworthy-Bold", size: 44) ?? .boldSystemFont(ofSize: 44), .foregroundColor: UIColor(red: 0.1, green: 0.2, blue: 0.5, alpha: 1)]
            ("Q3 roadmap" as NSString).draw(at: CGPoint(x: 40, y: 36), withAttributes: ink)
            for (index, line) in ["Search", "Sharing", "Offline"].enumerated() {
                ("→ \(line)" as NSString).draw(at: CGPoint(x: 70, y: 140 + CGFloat(index) * 90), withAttributes: ink)
            }
        }
    }()
}
