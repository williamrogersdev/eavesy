import XCTest
@testable import SwiftAudio

final class GuestBridgeTests: XCTestCase {
    let steps = "Calculate 24 times 7 then write the result into TextEdit"

    func testDraftBoundary() throws {
        let draft = try GuestProposal(id: UUID(), steps: steps)
        let payload = try JSONEncoder().encode(draft)
        XCTAssertThrowsError(try JSONDecoder().decode(String.self, from: payload))
        for invalid in ["", " ", "??", steps + "\n", steps + "\u{2028}", steps + "\u{202e}", String(repeating: "x", count: 3001)] {
            XCTAssertThrowsError(try GuestProposal(id: UUID(), steps: invalid), invalid)
        }
    }

    func testAppAvailabilityIsCheckedInsideGuest() throws {
        let proposed = try GuestProposal(id: UUID(), steps: "Open ExampleGuestOnlyApplication")
        XCTAssertThrowsError(try GuestProposal(id: proposed.id, steps: proposed.steps, inGuest: true))
        XCTAssertThrowsError(try GuestProposal(id: UUID(), steps: "Open Eavesy"))
    }

    func testOnlyOneDraftCanBeActive() throws {
        var inbox = GuestInbox()
        let draft = try GuestProposal(id: UUID(), steps: steps)
        let other = try GuestProposal(id: UUID(), steps: steps)
        try inbox.queue(draft)
        XCTAssertThrowsError(try inbox.queue(draft))
        try inbox.queue(other)
        XCTAssertEqual(inbox.state(draft.id), "awaiting_user")
        XCTAssertEqual(inbox.begin(draft.id)?.steps, steps)
        XCTAssertNil(inbox.begin(other.id))
        inbox.remove(other.id, reason: "withdrawn")
        inbox.update(draft.id, .stopping)
        inbox.update(draft.id, .running)
        XCTAssertEqual(inbox.state(draft.id), "stopping")
        inbox.update(draft.id, .finished)
        inbox.update(draft.id, .disconnected)
        XCTAssertEqual(inbox.state(draft.id), "finished")
        XCTAssertNil(inbox.active)
        XCTAssertNil(inbox.begin(other.id))
        XCTAssertThrowsError(try inbox.queue(other))
    }

    func testBoundedQueueAndHistory() throws {
        var inbox = GuestInbox()
        for _ in 0..<4 { try inbox.queue(GuestProposal(id: UUID(), steps: steps)) }
        XCTAssertThrowsError(try inbox.queue(GuestProposal(id: UUID(), steps: steps)))
        let first = try XCTUnwrap(inbox.pending.first)
        inbox.remove(first.id, reason: "declined")
        for _ in 0..<64 {
            let draft = try GuestProposal(id: UUID(), steps: steps)
            try inbox.queue(draft)
            inbox.remove(draft.id, reason: "withdrawn")
        }
        XCTAssertNil(inbox.state(first.id))
    }

    func testOnlyCompleteStatusLinesReachAgent() {
        var parser = GuestEvents()
        XCTAssertEqual(parser.consume(Data("agent.pressed\ndraft.run".utf8)), [])
        XCTAssertEqual(parser.consume(Data("ning\ndraft.failed extra\n".utf8)), [.running])
        XCTAssertEqual(parser.consume(Data(repeating: 65, count: 8192)), [])
        XCTAssertEqual(parser.consume(Data("draft.running\ndraft.st".utf8)), [])
        XCTAssertEqual(parser.consume(Data("opped\n".utf8)), [.stopped])
        XCTAssertEqual(parser.consume(Data("ignored\ndraft.finished\ndraft.stopped\n".utf8)), [.finished, .stopped])
    }
}
