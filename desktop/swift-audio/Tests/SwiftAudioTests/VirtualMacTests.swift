import XCTest
@testable import SwiftAudio

final class VirtualMacTests: XCTestCase {
    func testAcknowledgementTimesOutWithoutClosingTheGuest() throws {
        let pipe = Pipe()
        let input = pipe.fileHandleForReading
        try pipe.fileHandleForWriting.write(contentsOf: Data("draft-".utf8))
        XCTAssertFalse(VirtualMac.confirmed(input, timeout: 0.02))
        try pipe.fileHandleForWriting.write(contentsOf: Data("draft-ready\n".utf8))
        XCTAssertTrue(VirtualMac.confirmed(input, timeout: 0.2))
    }

    func testScreenSharingUsesOnlyPrivateGuestAddresses() {
        XCTAssertEqual(VirtualMac.desktopURL("192.168.64.2")?.absoluteString, "vnc://192.168.64.2")
        XCTAssertNotNil(VirtualMac.desktopURL("172.16.2.1"))
        XCTAssertNotNil(VirtualMac.desktopURL("10.0.0.2"))
        for host in ["example.org", "127.0.0.1", "192.168.1.1@other.org", "172.32.0.1",
                     "10.0.0.1:5900", "10.0.00.1", "10.2.3.256", "10.1.2.3/path"] {
            XCTAssertNil(VirtualMac.desktopURL(host))
        }
    }

    @MainActor func testGuestBoundary() async {
        XCTAssertEqual(VirtualMac.boot, ["run", "eavesy-workspace", "--no-graphics", "--no-clipboard", "--no-audio"])
        XCTAssertEqual(VirtualMac.launch, ["exec", "-i", "eavesy-workspace", "/Applications/Eavesy.app/Contents/MacOS/SwiftAudio", "--do-draft"])
        let vm = VirtualMac()
        vm.start(String(repeating: "x", count: 12001))
        XCTAssertFalse(vm.running)
    }

    @MainActor func testDisposableGuest() async throws {
        try await checkGuest(agent: false)
    }

    @MainActor func testDisposableAgentGuest() async throws {
        try await checkGuest(agent: true)
    }

    @MainActor private func checkGuest(agent: Bool) async throws {
        guard ProcessInfo.processInfo.environment["EAVESY_TEST_DISPOSABLE_WORKSPACE"] == "1" else {
            throw XCTSkip("Requires a disposable, prepared eavesy-workspace guest.")
        }
        let vm = VirtualMac()
        let steps = "Calculate 24 times 7 then write the result into TextEdit"
        var phases: [GuestPhase] = []
        if agent {
            vm.start(steps, proposal: try GuestProposal(id: UUID(), steps: steps)) { phases.append($0) }
        } else { vm.start(steps) }
        defer { if vm.running { vm.stop() } }
        for _ in 0..<120 where vm.running && !vm.ready {
            try await Task.sleep(for: .seconds(1))
        }
        XCTAssertTrue(vm.ready, vm.status)
        guard vm.ready else { return }
        try await Task.sleep(for: .seconds(3))
        XCTAssertTrue(vm.ready, vm.status)
        if agent {
            XCTAssertEqual(phases, [.awaitingGuest])
            vm.cancelDraft()
            for _ in 0..<100 where phases.last == .awaitingGuest {
                try await Task.sleep(for: .milliseconds(100))
            }
            XCTAssertEqual(phases, [.awaitingGuest, .stopped], vm.status)
            XCTAssertTrue(vm.running)
        }
        vm.stop()
        for _ in 0..<30 where vm.running { try await Task.sleep(for: .seconds(1)) }
        XCTAssertFalse(vm.running, vm.status)
        if agent { XCTAssertEqual(phases.last, .stopped) }
    }
}
