import XCTest
@testable import EavesyKit

final class AskTests: XCTestCase {
    private var server: FakeServer!
    private var api: EavesyAPI!

    override func setUp() {
        server = FakeServer()
        let server = self.server!
        api = EavesyAPI(base: URL(string: "https://eavesy.test")!, transport: server) { "eavesy_device_test" }
    }

    private func json(_ data: Data) throws -> [String: Any] {
        try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    }

    func testAQuestionGoesAsThePhoneWithTheLocalClock() async throws {
        server.respond = { _ in (200, #"{"content":[{"type":"text","text":"You agreed to send the quote."},{"type":"text","text":"- By Friday"}],"stopReason":"end_turn"}"#) }
        let zone = try XCTUnwrap(TimeZone(secondsFromGMT: -5 * 3600))
        let answer = try await api.ask([AskMessage(role: .user, text: "What did I agree to?")], now: Date(timeIntervalSince1970: 1_800_000_000), timeZone: zone)
        XCTAssertEqual(answer, "You agreed to send the quote.\n\n- By Friday")

        let call = try XCTUnwrap(server.calls.first)
        XCTAssertEqual(call.method, "POST")
        XCTAssertEqual(call.path, "/api/assistant/turn")
        XCTAssertEqual(call.headers["authorization"], "Bearer eavesy_device_test")
        let body = try json(call.body)
        XCTAssertEqual(body["features"] as? [String], ["phone"])
        let clock = try XCTUnwrap(body["clock"] as? [String: Any])
        XCTAssertEqual(clock["nowMs"] as? Int, 1_800_000_000_000)
        XCTAssertEqual(clock["tzOffsetMin"] as? Int, -300)
        let messages = try XCTUnwrap(body["messages"] as? [[String: Any]])
        XCTAssertEqual(messages.count, 1)
        XCTAssertEqual(messages[0]["role"] as? String, "user")
        XCTAssertEqual((messages[0]["content"] as? [[String: String]])?.first, ["type": "text", "text": "What did I agree to?"])
    }

    func testAnAnswerWithNoWordsIsAnError() async {
        server.respond = { _ in (200, #"{"content":[{"type":"tool_use","id":"t","name":"x","input":{}}],"stopReason":"tool_use"}"#) }
        do {
            _ = try await api.ask([AskMessage(role: .user, text: "Hi")])
            XCTFail("expected an error")
        } catch {}
    }

    func testALongConversationKeepsItsEndAndStartsAtAQuestion() {
        var thread: [AskMessage] = []
        for turn in 0..<30 {
            thread.append(AskMessage(role: .user, text: "q\(turn)"))
            thread.append(AskMessage(role: .assistant, text: "a\(turn)"))
        }
        thread.append(AskMessage(role: .user, text: "last"))
        let kept = Ask.window(thread, limit: 40)
        // 40 from the end would begin on an answer, which is dropped.
        XCTAssertEqual(kept.count, 39)
        XCTAssertEqual(kept.first?.role, .user)
        XCTAssertEqual(kept.last?.text, "last")
    }

    func testAnOverlongQuestionIsCutToWhatTheServerTakes() throws {
        let body = Ask.turnBody([AskMessage(role: .user, text: String(repeating: "x", count: 9_000))], now: Date(), timeZone: .gmt)
        let messages = try XCTUnwrap(body["messages"] as? [[String: Any]])
        let text = try XCTUnwrap((messages[0]["content"] as? [[String: String]])?.first?["text"])
        XCTAssertEqual(text.count, 8_000)
    }

    func testAQuestionAboutOneRecordingGoesToThatRecording() async throws {
        server.respond = { _ in (200, #"{"reply":" Ship on Tuesday. "}"#) }
        let thread = [AskMessage(role: .user, text: "What was decided?")]
        let answer = try await api.ask(aboutRecording: "mtg_1", thread)
        XCTAssertEqual(answer, "Ship on Tuesday.")
        let call = try XCTUnwrap(server.calls.first)
        XCTAssertEqual(call.path, "/api/meetings/mtg_1/chat")
        let messages = try XCTUnwrap(try json(call.body)["messages"] as? [[String: String]])
        XCTAssertEqual(messages, [["role": "user", "content": "What was decided?"]])
    }

    func testARecordingStillBeingWrittenIsItsOwnError() async {
        server.respond = { _ in (409, #"{"error":"not_ready"}"#) }
        do {
            _ = try await api.ask(aboutRecording: "mtg_1", [AskMessage(role: .user, text: "?")])
            XCTFail("expected an error")
        } catch APIError.http(let status, let message) {
            XCTAssertEqual(status, 409)
            XCTAssertEqual(message, "not_ready")
        } catch {
            XCTFail("unexpected \(error)")
        }
    }

    // MARK: Summaries

    func testASummaryIsReadIntoItsParts() throws {
        let text = #"""
        {"meetingId":"m","status":"complete","title":"Roadmap","transcriptReady":true,
         "transcript":[{"startMs":0,"text":"Hi","speaker":"Sam"},{"startMs":900,"text":"Hello","speaker":"Ana"},{"startMs":1800,"text":"So","speaker":"Sam"}],
         "notesMd":"ask about pricing","summaryOverrideMd":null,
         "summary":{"tldr":" We ship Tuesday. ",
           "decisionsJson":"[{\"text\":\"Ship Tuesday\"},{\"text\":\"  \"}]",
           "actionItemsJson":"[{\"text\":\"Send the quote\",\"owner\":\"Sam\",\"due\":\"Friday\",\"completed\":false},{\"text\":\"Book the room\"}]",
           "followUpsJson":"[{\"text\":\"Check with legal\"}]",
           "openQuestionsJson":"not json"}}
        """#
        let result = try JSONDecoder().decode(SessionResult.self, from: Data(text.utf8))
        let summary = try XCTUnwrap(result.summary)
        XCTAssertEqual(summary.overview, "We ship Tuesday.")
        XCTAssertEqual(summary.decisions, ["Ship Tuesday"])
        XCTAssertEqual(summary.actionItems, [
            .init(text: "Send the quote", owner: "Sam", due: "Friday"),
            .init(text: "Book the room", owner: nil, due: nil),
        ])
        XCTAssertEqual(summary.followUps, ["Check with legal"])
        XCTAssertEqual(summary.openQuestions, [])
        XCTAssertFalse(summary.isEmpty)
        XCTAssertEqual(result.speakers, ["Sam", "Ana"])
        XCTAssertEqual(result.notesMd, "ask about pricing")
    }

    func testAResultFromAnOlderServerStillReads() throws {
        let text = #"{"meetingId":"m","status":"processing","title":null,"transcriptReady":false,"transcript":[],"summary":{"tldr":null,"decisionsJson":null,"actionItemsJson":null}}"#
        let result = try JSONDecoder().decode(SessionResult.self, from: Data(text.utf8))
        XCTAssertEqual(result.summary?.isEmpty, true)
        XCTAssertNil(result.notesMd)
    }

    // MARK: Meetings

    func testTheCalendarIsReadWithWhoIsInvited() async throws {
        server.respond = { _ in
            (200, #"""
            {"connected":true,"captureDefault":"mac",
             "current":null,
             "next":{"id":"ev_1","title":" Design review ","startsAt":1800000600000,"endsAt":1800004200000,"meetingUrl":null,"platform":"meet",
                     "attendees":[{"email":"a@example.com","name":"A"},{"email":"b@example.com"}],"recorded":false,"recordChoice":"record","captureMode":null,"mode":"mac","notetakerCanJoin":false},
             "upcoming":[]}
            """#)
        }
        let calendar = try await api.calendar()
        XCTAssertEqual(server.calls.first?.path, "/api/calendar-events")
        let next = try XCTUnwrap(calendar.next)
        XCTAssertEqual(next.title, "Design review")
        XCTAssertEqual(next.people, 2)
        XCTAssertEqual(next.startsAt, Date(timeIntervalSince1970: 1_800_000_600))
    }

    func testTheMeetingOfferedIsTheOneOnNowOrAboutToStart() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let soon = CalendarEvent(id: "soon", title: "Soon", startsAt: now.addingTimeInterval(10 * 60), endsAt: now.addingTimeInterval(40 * 60))
        let later = CalendarEvent(id: "later", title: "Later", startsAt: now.addingTimeInterval(3 * 3600), endsAt: now.addingTimeInterval(4 * 3600))
        let running = CalendarEvent(id: "on", title: "On", startsAt: now.addingTimeInterval(-600), endsAt: now.addingTimeInterval(600))
        XCTAssertEqual(CalendarNow(connected: true, current: running, next: soon).upNext(at: now)?.id, "on")
        XCTAssertEqual(CalendarNow(connected: true, current: nil, next: soon).upNext(at: now)?.id, "soon")
        XCTAssertNil(CalendarNow(connected: true, current: nil, next: later).upNext(at: now))
        // What was fetched a while ago has since ended.
        XCTAssertNil(CalendarNow(connected: true, current: running, next: nil).upNext(at: now.addingTimeInterval(601)))
        XCTAssertNil(CalendarNow(connected: false, current: nil, next: nil).upNext(at: now))
    }

    func testAMeetingRecordingIsLinkedToItsCalendarEvent() async throws {
        server.respond = { _ in (201, #"{"meetingId":"mtg_9"}"#) }
        let id = UUID()
        _ = try await api.createSession(clientSessionId: id, title: "Design review", startedAt: Date(timeIntervalSince1970: 1_800_000_000), meeting: true)
        _ = try await api.createSession(clientSessionId: id, title: nil, startedAt: Date(timeIntervalSince1970: 1_800_000_000))
        let first = try json(server.calls[0].body)
        XCTAssertEqual(first["kind"] as? String, "meeting")
        XCTAssertEqual(first["title"] as? String, "Design review")
        XCTAssertNil(try json(server.calls[1].body)["kind"])
    }
}
