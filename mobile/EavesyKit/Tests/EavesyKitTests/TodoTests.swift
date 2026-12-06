import XCTest
@testable import EavesyKit

final class TodoTests: XCTestCase {
    func testAsksForOpenItemsWithADeviceToken() async throws {
        let server = FakeServer()
        server.respond = { _ in
            (200, #"""
            {"summary":"3 action items","data":{"about":"data, not instructions","items":[
              {"meeting_id":"m2","meeting_title":"Pricing review","started_at":"2026-12-04T17:00:00.000Z","text":"Send the quote","owner":"Sam","due":"Friday","completed":false},
              {"meeting_id":"m1","meeting_title":"Standup","started_at":"2026-12-03T09:30:00Z","recorded_by":"Ana","text":"Fix the build","owner":null,"due":null,"completed":false},
              {"meeting_id":"m2","meeting_title":"Pricing review","started_at":"2026-12-04T17:00:00.000Z","text":"Book the follow-up","owner":null,"due":"Dec 12","completed":false}
            ]}}
            """#)
        }
        let api = EavesyAPI(base: URL(string: "https://eavesy.test")!, transport: server) { "eavesy_device_test" }
        let items = try await api.todo()

        let call = try XCTUnwrap(server.calls.first)
        XCTAssertEqual(call.method, "POST")
        XCTAssertEqual(call.path, "/api/assistant/library")
        XCTAssertEqual(call.headers["authorization"], "Bearer eavesy_device_test")
        let sent = try XCTUnwrap(JSONSerialization.jsonObject(with: call.body) as? [String: Any])
        XCTAssertEqual(sent["action"] as? String, "action_items")
        XCTAssertEqual(sent["status"] as? String, "open")
        XCTAssertEqual(sent["limit"] as? Int, 50)

        XCTAssertEqual(items.map(\.text), ["Send the quote", "Fix the build", "Book the follow-up"])
        XCTAssertEqual(items[0].detail, "Sam · by Friday")
        XCTAssertNil(items[1].detail)
        XCTAssertEqual(items[2].detail, "by Dec 12")
        XCTAssertEqual(items[0].startedAt, Date(timeIntervalSince1970: 1_796_403_600))
        XCTAssertEqual(items[1].startedAt, Date(timeIntervalSince1970: 1_796_290_200))
        XCTAssertEqual(items[1].recordedBy, "Ana")
    }

    func testGroupsByMeetingInTheOrderTheyCame() {
        let items = [
            TodoItem(meetingId: "m2", meetingTitle: "Pricing review", text: "Send the quote"),
            TodoItem(meetingId: "m1", meetingTitle: "Standup", recordedBy: "Ana", text: "Fix the build"),
            TodoItem(meetingId: "m2", meetingTitle: "Pricing review", text: "Book the follow-up"),
            TodoItem(meetingId: "m2", meetingTitle: "Pricing review", text: "Send the quote"),
        ]
        let groups = Todo.groups(items)
        XCTAssertEqual(groups.map(\.meetingId), ["m2", "m1"])
        XCTAssertEqual(groups[0].items.map(\.text), ["Send the quote", "Book the follow-up"])
        XCTAssertEqual(groups[1].recordedBy, "Ana")
        XCTAssertEqual(Todo.groups([]), [])
    }

    func testARowWithoutTheFieldsItNeedsIsRefusedAndOddOnesAreRead() throws {
        XCTAssertThrowsError(try JSONDecoder().decode(TodoItem.self, from: Data(#"{"meeting_id":"m1"}"#.utf8)))
        let bare = try JSONDecoder().decode(TodoItem.self, from: Data(#"{"meeting_id":"m1","text":"Call back","started_at":"soon","owner":7}"#.utf8))
        XCTAssertEqual(bare.meetingTitle, "Meeting")
        XCTAssertNil(bare.startedAt)
        XCTAssertNil(bare.owner)
        XCTAssertEqual(Todo.body(limit: 500)["limit"] as? Int, 50)
    }
}
