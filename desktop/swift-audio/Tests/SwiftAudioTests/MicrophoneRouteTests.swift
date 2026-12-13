import XCTest
@testable import SwiftAudio

final class MicrophoneRouteTests: XCTestCase {
    func testRouteChangesAndRecovery() {
        XCTAssertEqual(MicrophoneRoute.decide(current: "a", running: true, next: "a"), .keep)
        XCTAssertEqual(MicrophoneRoute.decide(current: "a", running: true, next: "b"), .reopen)
        XCTAssertEqual(MicrophoneRoute.decide(current: "a", running: false, next: "a"), .reopen)
        XCTAssertEqual(MicrophoneRoute.decide(current: "a", running: true, next: nil), .wait)
        XCTAssertEqual(MicrophoneRoute.decide(current: nil, running: false, next: nil), .wait)
        XCTAssertEqual(MicrophoneRoute.decide(current: nil, running: false, next: "b"), .reopen)
    }
}
