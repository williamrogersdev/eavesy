import XCTest
@testable import SwiftAudio

final class WorkspaceTests: XCTestCase {
    func testClosedJobsKeepTheLatest64() {
        var history = ClosedJobs()
        let ids = (0..<65).map { _ in UUID() }
        for id in ids { history.record(id, "dismissed") }
        XCTAssertNil(history[ids[0]])
        for id in ids.dropFirst() { XCTAssertEqual(history[id], "dismissed") }
        history.record(ids[1], "withdrawn")
        history.record(UUID(), "dismissed")
        XCTAssertNil(history[ids[2]])
        XCTAssertEqual(history[ids[1]], "withdrawn")
    }

    func testAgentStepLimitAndCorrelation() throws {
        let id = UUID()
        let twelve = Array(repeating: "Visit example.org", count: 12).joined(separator: " then ")
        XCTAssertEqual(try BrowserProposal(twelve, id: id).id, id)
        XCTAssertThrowsError(try BrowserProposal(twelve + " then Visit example.org"))
    }

    func testAgentOnlyGetsWebSteps() throws {
        let proposal = try BrowserProposal("Visit www.python.org then type asyncio into Search")
        XCTAssertEqual(proposal.preview, "Visit https://www.python.org\nType asyncio into Search")
        XCTAssertThrowsError(try BrowserProposal("Visit example.org then open Calendar"))
        XCTAssertThrowsError(try BrowserProposal("Visit example.org then write hello into TextEdit"))
        XCTAssertThrowsError(try BrowserProposal("Visit example.org\nshow"))
        XCTAssertThrowsError(try BrowserProposal("Visit example.org/\u{202e}hello"))
        XCTAssertThrowsError(try BrowserProposal("In Calendar, click Today"))
        XCTAssertFalse(DoWorkflow(steps: [.click("Save")]).browserOnly)
        XCTAssertFalse(DoWorkflow(steps: [.visit(URL(string: "https://example.org")!), .pageNote]).browserOnly)
    }

    @MainActor func testHandoffDoesNotApprovePendingClick() async throws {
        let gate = WorkspaceGate()
        let task = Task { try await gate.checkpoint(review: "Submit") }
        for _ in 0..<100 where gate.phase == .running {
            try await Task.sleep(for: .milliseconds(5))
        }
        XCTAssertEqual(gate.phase, .review("Submit"))
        gate.pause()
        gate.takeOver()
        XCTAssertEqual(gate.phase, .manual)
        gate.approve()
        XCTAssertEqual(gate.phase, .manual)
        gate.resume()
        XCTAssertEqual(gate.phase, .review("Submit"))
        gate.approve()
        try await task.value
        XCTAssertEqual(gate.phase, .running)
    }

    @MainActor func testCancellationAndIsolation() async throws {
        let first = WorkspaceGate()
        let second = WorkspaceGate()
        first.pause()
        XCTAssertEqual(first.phase, .pausing)
        let task = Task { try await first.checkpoint() }
        for _ in 0..<100 where first.phase == .pausing {
            try await Task.sleep(for: .milliseconds(5))
        }
        XCTAssertEqual(first.phase, .paused)
        try await second.checkpoint()
        task.cancel()
        do { try await task.value; XCTFail("Expected cancellation") }
        catch is CancellationError {}
        first.finish("Stopped")
        first.resume()
        XCTAssertTrue(first.completed)
        XCTAssertEqual(second.phase, .running)
    }
}

extension WorkspaceTests {
    func testSingleViewActions() throws {
        let revision = UUID()
        let page = AgentPage(revision: revision, controls: [
            AgentControl(label: "About", kind: "click"), AgentControl(label: "Search", kind: "fill")
        ], excerpt: "Example")
        var call = BridgeRequest(request: UUID(), operation: "browser_act", steps: nil, job: UUID(),
                                 assistant: nil, revision: revision, index: 0)
        XCTAssertEqual(try page.selection(call).label, "About")
        call.index = 1
        XCTAssertThrowsError(try page.selection(call))
        call.value = "Two lines\nHere"
        XCTAssertThrowsError(try page.selection(call))
        call.value = "Solar"
        XCTAssertEqual(try page.selection(call).label, "Search")
        call.index = 0
        XCTAssertThrowsError(try page.selection(call))
        call.value = nil
        call.index = -1
        XCTAssertThrowsError(try page.selection(call))
        call.index = 0
        call.revision = UUID()
        XCTAssertThrowsError(try page.selection(call))
    }
}
