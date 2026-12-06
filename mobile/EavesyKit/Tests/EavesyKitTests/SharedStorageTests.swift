import CoreGraphics
import ImageIO
import UniformTypeIdentifiers
import XCTest
@testable import EavesyKit

/// A Keychain item standing in memory, which can be told to refuse writes
/// (what a build without the shared access group gets).
final class MemorySlot: SecretSlot, @unchecked Sendable {
    private let lock = NSLock()
    private var value: String?
    var refuses = false

    init(_ value: String? = nil) { self.value = value }

    func read() -> String? { lock.withLock { value } }
    func write(_ value: String) -> Bool {
        lock.withLock {
            guard !refuses else { return false }
            self.value = value
            return true
        }
    }
    func delete() { lock.withLock { value = nil } }
}

final class SharedStorageTests: XCTestCase {
    private var root: URL!
    private let home = URL(string: "https://eavesy.test")!

    override func setUpWithError() throws {
        root = FileManager.default.temporaryDirectory.appendingPathComponent("eavesy-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: root)
    }

    // MARK: The device token's move to the shared Keychain group

    func testTheTokenMovesToTheSharedSlotAndLeavesTheOldOne() {
        let shared = MemorySlot(), old = MemorySlot(Credentials.encode(["eavesy_device_a"], for: home))
        let credentials = Credentials(places: [shared, old])
        XCTAssertTrue(credentials.migrate())
        XCTAssertEqual(shared.read(), Credentials.encode(["eavesy_device_a"], for: home))
        XCTAssertNil(old.read())
        XCTAssertEqual(credentials.token(for: home), "eavesy_device_a")
    }

    func testAFailedMoveKeepsTheTokenWhereItWasAndStillSignsIn() {
        let shared = MemorySlot(), old = MemorySlot(Credentials.encode(["eavesy_device_a"], for: home))
        shared.refuses = true
        let credentials = Credentials(places: [shared, old])
        XCTAssertFalse(credentials.migrate())
        XCTAssertEqual(old.read(), Credentials.encode(["eavesy_device_a"], for: home))
        XCTAssertEqual(credentials.token(for: home), "eavesy_device_a")

        // The next launch, with the group working, finishes the move.
        shared.refuses = false
        XCTAssertTrue(credentials.migrate())
        XCTAssertNil(old.read())
        XCTAssertEqual(credentials.token(for: home), "eavesy_device_a")
    }

    func testASharedTokenWinsOverAnOlderCopy() {
        let shared = MemorySlot(Credentials.encode(["eavesy_device_new"], for: home))
        let old = MemorySlot(Credentials.encode(["eavesy_device_old"], for: home))
        let credentials = Credentials(places: [shared, old])
        XCTAssertTrue(credentials.migrate())
        XCTAssertNil(old.read())
        XCTAssertEqual(credentials.token(for: home), "eavesy_device_new")
    }

    func testSavingFallsBackWhenTheSharedSlotRefusesAndClearingEmptiesBoth() {
        let shared = MemorySlot(), old = MemorySlot()
        shared.refuses = true
        let credentials = Credentials(places: [shared, old])
        XCTAssertTrue(credentials.save(token: "eavesy_device_a", for: home))
        XCTAssertEqual(credentials.token(for: home), "eavesy_device_a")

        shared.refuses = false
        XCTAssertTrue(credentials.save(token: "eavesy_device_b", for: home))
        XCTAssertNil(old.read(), "a token saved in the shared slot leaves no older copy behind")
        XCTAssertEqual(credentials.current()?.base, home)
        XCTAssertEqual(credentials.current()?.token, "eavesy_device_b")

        credentials.clear()
        XCTAssertNil(credentials.token(for: home))
    }

    func testTheAppsOwnGroupIsOnlyAFallbackWhenItIsAnotherPlace() {
        XCTAssertEqual(Credentials.ownGroup(default: "TEAM1234.com.eavesy.mobile", shared: AppGroup.identifier), "TEAM1234.com.eavesy.mobile")
        // The simulator files items with no group in the App Group: one place, not two.
        XCTAssertNil(Credentials.ownGroup(default: AppGroup.identifier, shared: AppGroup.identifier))
        XCTAssertNil(Credentials.ownGroup(default: nil, shared: AppGroup.identifier))
    }

    func testMigratingTwiceKeepsTheToken() {
        let shared = MemorySlot(), old = MemorySlot(Credentials.encode(["eavesy_device_a"], for: home))
        let credentials = Credentials(places: [shared, old])
        XCTAssertTrue(credentials.migrate())
        XCTAssertTrue(credentials.migrate())
        XCTAssertEqual(credentials.token(for: home), "eavesy_device_a")
    }

    // MARK: The outbox's move to the App Group container

    private func oldOutbox(_ notes: [String]) throws -> (URL, [OutboxItem]) {
        let old = root.appendingPathComponent("Old", isDirectory: true)
        let store = try OutboxStore(root: old)
        var items: [OutboxItem] = []
        for note in notes { items.append(try store.addNote(note)) }
        return (old, items)
    }

    func testEveryCaptureMovesWithItsFilesAndTheOldFolderGoes() throws {
        let (old, items) = try oldOutbox(["first", "second"])
        let new = root.appendingPathComponent("Shared", isDirectory: true)

        let report = OutboxMigration.run(from: old, to: new)
        XCTAssertEqual(Set(report.moved), Set(items.map(\.id)))
        XCTAssertTrue(report.finished)
        XCTAssertFalse(FileManager.default.fileExists(atPath: old.path))

        let store = try OutboxStore(root: new)
        XCTAssertEqual(Set(store.items.map(\.text)), ["first", "second"])
        for item in items {
            XCTAssertEqual(try String(contentsOf: store.fileURL(try XCTUnwrap(store.item(item.id)))!, encoding: .utf8), item.text)
        }
        XCTAssertFalse(FileManager.default.fileExists(atPath: new.appendingPathComponent(".staging").path))
    }

    func testACaptureThatFailsToCopyStaysAndMovesOnTheNextLaunch() throws {
        let (old, items) = try oldOutbox(["kept", "stuck"])
        let new = root.appendingPathComponent("Shared", isDirectory: true)
        let stuck = items[1].id.uuidString.lowercased()

        let first = OutboxMigration.run(from: old, to: new) { from, to in
            if from.lastPathComponent == stuck { throw CocoaError(.fileWriteOutOfSpace) }
            try FileManager.default.copyItem(at: from, to: to)
        }
        XCTAssertEqual(first.left, [items[1].id])
        XCTAssertFalse(first.finished)
        // Never lost: still whole in the old place.
        XCTAssertEqual(try OutboxStore(root: old).item(items[1].id)?.text, "stuck")
        XCTAssertNil(try OutboxStore(root: new).item(items[1].id))

        let second = OutboxMigration.run(from: old, to: new)
        XCTAssertEqual(second.moved, [items[1].id])
        XCTAssertTrue(second.finished)
        XCTAssertEqual(Set(try OutboxStore(root: new).items.map(\.text)), ["kept", "stuck"])
    }

    func testACopyMissingItsRecordIsNeverMovedIntoPlace() throws {
        let (old, items) = try oldOutbox(["half"])
        let new = root.appendingPathComponent("Shared", isDirectory: true)
        let report = OutboxMigration.run(from: old, to: new) { from, to in
            // A copy that stopped part-way: the folder, without item.json.
            try FileManager.default.createDirectory(at: to, withIntermediateDirectories: true)
            try FileManager.default.copyItem(at: from.appendingPathComponent("note.md"), to: to.appendingPathComponent("note.md"))
        }
        XCTAssertEqual(report.left, [items[0].id])
        XCTAssertFalse(FileManager.default.fileExists(atPath: new.appendingPathComponent(items[0].id.uuidString.lowercased()).path))
        XCTAssertEqual(try OutboxStore(root: old).item(items[0].id)?.text, "half")
    }

    func testACrashAfterTheMoveKeepsTheNewCopyAndDropsTheOld() throws {
        let (old, items) = try oldOutbox(["moved"])
        let new = root.appendingPathComponent("Shared", isDirectory: true)
        let name = items[0].id.uuidString.lowercased()
        // The last run renamed the copy into place and died before removing the old one;
        // since then the new copy has moved on (it was uploaded).
        try FileManager.default.createDirectory(at: new, withIntermediateDirectories: true)
        try FileManager.default.copyItem(at: old.appendingPathComponent(name), to: new.appendingPathComponent(name))
        let newStore = try OutboxStore(root: new)
        try newStore.update(items[0].id) { $0.remoteId = "cap_1" }
        // And a half-made copy was left in staging.
        try FileManager.default.createDirectory(at: new.appendingPathComponent(".staging/\(name)"), withIntermediateDirectories: true)

        let report = OutboxMigration.run(from: old, to: new)
        XCTAssertEqual(report.moved, [items[0].id])
        XCTAssertFalse(FileManager.default.fileExists(atPath: old.path))
        XCTAssertEqual(try OutboxStore(root: new).item(items[0].id)?.remoteId, "cap_1")
        XCTAssertFalse(FileManager.default.fileExists(atPath: new.appendingPathComponent(".staging").path))
    }

    func testNothingToMoveIsNotAnError() {
        let report = OutboxMigration.run(from: root.appendingPathComponent("Missing"), to: root.appendingPathComponent("Shared"))
        XCTAssertTrue(report.finished)
        XCTAssertTrue(report.moved.isEmpty)
    }

    // MARK: Two processes, one outbox

    func testAnUpdateKeepsWhatAnotherProcessWroteMeanwhile() throws {
        let app = try OutboxStore(root: root)
        let note = try app.addNote("shared")
        let share = try OutboxStore(root: root, loadNow: false, recovers: false)
        // The extension's upload finished and it recorded the server's id.
        try XCTUnwrap(try share.update(note.id) { $0.remoteId = "cap_9" })
        // The app, holding an older copy, changes another field.
        try app.update(note.id) { $0.attempts = 3 }
        let disk = try OutboxStore(root: root).item(note.id)
        XCTAssertEqual(disk?.remoteId, "cap_9")
        XCTAssertEqual(disk?.attempts, 3)
        XCTAssertEqual(app.item(note.id)?.remoteId, "cap_9")
    }

    func testLoadingPicksUpWhatAnotherProcessSavedOrChanged() throws {
        let app = try OutboxStore(root: root)
        let mine = try app.addNote("mine")
        let share = try OutboxStore(root: root, loadNow: false, recovers: false)
        let theirs = try share.addNote("theirs")
        try share.update(mine.id) { $0.remoteId = "cap_1" }

        app.load()
        XCTAssertEqual(app.item(theirs.id)?.text, "theirs")
        XCTAssertEqual(app.item(mine.id)?.remoteId, "cap_1")
    }

    func testOnlyTheRecordingProcessEndsARecordingLeftOpen() throws {
        let first = try OutboxStore(root: root)
        var item = OutboxItem(kind: .recording, title: "Voice note")
        item.state = .recording
        try first.save(item)

        let share = try OutboxStore(root: root, recovers: false)
        XCTAssertEqual(share.item(item.id)?.state, .recording)

        let app = try OutboxStore(root: root)
        XCTAssertEqual(app.item(item.id)?.state, .pending)
        // Written back, so an update (which reads the disk) doesn't bring the old state back.
        try app.update(item.id) { $0.attempts = 1 }
        XCTAssertEqual(try OutboxStore(root: root, recovers: false).item(item.id)?.state, .pending)
    }

    // MARK: Background transfers

    private func request(_ method: String, _ path: String, captureId: UUID? = nil) -> URLRequest {
        var request = URLRequest(url: home.appendingPathComponent(path))
        request.httpMethod = method
        if let captureId { request.setValue(captureId.uuidString.lowercased(), forHTTPHeaderField: "x-client-capture-id") }
        return request
    }

    func testATransferIsReadBackFromItsRequest() throws {
        let id = UUID()
        XCTAssertEqual(Transfer(request("POST", "api/devices/captures", captureId: id)), .capture(id))
        XCTAssertEqual(Transfer(request("PUT", "api/sessions/mtg_1/segments/4")), .segment(meetingId: "mtg_1", index: 4))
        XCTAssertNil(Transfer(request("POST", "api/devices/captures")))
        XCTAssertNil(Transfer(request("POST", "api/sessions/mtg_1/finalize")))
        // The same capture is one key, however its request was built.
        let api = EavesyAPI(base: home) { "eavesy_device_test" }
        let built = try api.captureUploadRequest(clientId: id, contentType: "image/png", title: "Screenshot", capturedAt: Date())
        XCTAssertEqual(Transfer.key(built), Transfer.key(request("POST", "api/devices/captures", captureId: id)))
        XCTAssertEqual(built.value(forHTTPHeaderField: "authorization"), "Bearer eavesy_device_test")
    }

    func testAFinishedCaptureUploadIsRecordedAndNotSentAgain() async throws {
        let store = try OutboxStore(root: root)
        let note = try store.addNote("written before the app was closed")
        // The upload finished in the background after the app had gone.
        let finished = FinishedTransfer(transfer: .capture(note.id), status: 201, body: Data(#"{"id":"cap_7"}"#.utf8))
        XCTAssertTrue(SyncEngine.record(finished, in: try OutboxStore(root: root, loadNow: false)))

        store.load()
        XCTAssertEqual(store.item(note.id)?.remoteId, "cap_7")
        let server = FakeServer()
        _ = await SyncEngine(store: store, api: EavesyAPI(base: home, transport: server) { "t" }, readText: { _ in nil }).drain()
        XCTAssertTrue(server.calls.isEmpty, "the note is not uploaded a second time")
        XCTAssertEqual(store.item(note.id)?.state, .synced)
    }

    func testFinishedSegmentsAreMarkedAndOnlyTheRestGoUp() async throws {
        let store = try OutboxStore(root: root)
        var item = OutboxItem(kind: .recording, title: "Voice note")
        try FileManager.default.createDirectory(at: store.folder(for: item.id), withIntermediateDirectories: true)
        for index in 0..<3 {
            try Data("audio\(index)".utf8).write(to: store.folder(for: item.id).appendingPathComponent("segment-\(index).m4a"))
            item.segments.append(.init(index: index, file: "segment-\(index).m4a", startMs: index * 60_000, durationMs: 60_000))
        }
        item.remoteId = "mtg_3"
        try store.save(item)

        for index in [0, 1] {
            XCTAssertTrue(SyncEngine.record(FinishedTransfer(transfer: .segment(meetingId: "mtg_3", index: index), status: 200, body: Data()), in: store))
        }
        // A refusal is left for the engine, which hears it itself.
        XCTAssertFalse(SyncEngine.record(FinishedTransfer(transfer: .segment(meetingId: "mtg_3", index: 2), status: 500, body: Data()), in: store))
        XCTAssertEqual(store.item(item.id)?.segments.map(\.uploaded), [true, true, false])

        let server = FakeServer()
        server.respond = { call in
            call.path.hasSuffix("/result")
                ? (200, #"{"meetingId":"mtg_3","status":"processing","title":null,"transcriptReady":false,"transcript":[],"summary":null}"#)
                : (200, "{}")
        }
        _ = await SyncEngine(store: store, api: EavesyAPI(base: home, transport: server) { "t" }, readText: { _ in nil }).drain()
        XCTAssertEqual(server.calls.map { "\($0.method) \($0.path)" }, [
            "PUT /api/sessions/mtg_3/segments/2",
            "POST /api/sessions/mtg_3/finalize?archive=none",
            "GET /api/sessions/mtg_3/result",
        ])
    }

    func testAnAnswerThatCannotBeReadIsLeftForTheEngine() throws {
        let store = try OutboxStore(root: root)
        let note = try store.addNote("x")
        XCTAssertFalse(SyncEngine.record(FinishedTransfer(transfer: .capture(note.id), status: 200, body: Data("<html>".utf8)), in: store))
        XCTAssertFalse(SyncEngine.record(FinishedTransfer(transfer: .capture(UUID()), status: 200, body: Data(#"{"id":"cap_x"}"#.utf8)), in: store))
        XCTAssertNil(store.item(note.id)?.remoteId)
    }

    func testARecordedIdIsNeverReplaced() throws {
        let store = try OutboxStore(root: root)
        let note = try store.addNote("x")
        try store.update(note.id) { $0.remoteId = "cap_first" }
        SyncEngine.record(FinishedTransfer(transfer: .capture(note.id), status: 200, body: Data(#"{"id":"cap_second"}"#.utf8)), in: store)
        XCTAssertEqual(store.item(note.id)?.remoteId, "cap_first")
    }

    func testASecondRequestForAnUploadUnderWayWaitsForIt() {
        let book = TransferBook<Int>()
        var heard: [String] = []
        // An upload an earlier process started, found running at launch: no one waits for it yet.
        book.begin(7, key: "capture-a")
        XCTAssertTrue(book.join("capture-a") { heard.append("engine \($0)") })
        XCTAssertFalse(book.join("capture-b") { _ in })
        book.received(7, Data("{\"id\":".utf8))
        book.received(7, Data("\"cap_1\"}".utf8))

        let (waiters, body) = book.finish(7)
        waiters.forEach { $0(201) }
        XCTAssertEqual(heard, ["engine 201"])
        XCTAssertEqual(String(decoding: body, as: UTF8.self), #"{"id":"cap_1"}"#)
        XCTAssertEqual(book.count, 0)
        // Once it has finished, a new request starts a new upload.
        XCTAssertFalse(book.join("capture-a") { _ in })
    }

    func testAnUploadNoOneWaitsForIsAnOrphan() {
        let book = TransferBook<Int>()
        book.begin(1, key: "segment-0")
        XCTAssertTrue(book.finish(1).waiters.isEmpty)
        // An unknown task (finished before this process adopted it) is an orphan too.
        XCTAssertTrue(book.finish(99).waiters.isEmpty)
    }

    // MARK: What the share extension keeps

    private func png(_ width: Int, _ height: Int) throws -> Data {
        let context = try XCTUnwrap(CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        context.setFillColor(CGColor(red: 0.2, green: 0.4, blue: 0.9, alpha: 1))
        context.fill(CGRect(x: 0, y: 0, width: width, height: height))
        let out = NSMutableData()
        let destination = try XCTUnwrap(CGImageDestinationCreateWithData(out, UTType.png.identifier as CFString, 1, nil))
        CGImageDestinationAddImage(destination, try XCTUnwrap(context.makeImage()), nil)
        XCTAssertTrue(CGImageDestinationFinalize(destination))
        return out as Data
    }

    func testASharedScreenshotFileIsCopiedUntouched() throws {
        let store = try OutboxStore(root: root.appendingPathComponent("Outbox"))
        let shared = root.appendingPathComponent("shared.png")
        let bytes = try png(1_170, 2_532)
        try bytes.write(to: shared)

        let item = try SharedCapture.keepImage(file: shared, in: store)
        XCTAssertEqual(item.kind, .screenshot)
        XCTAssertEqual(item.contentType, "image/png")
        XCTAssertEqual(try Data(contentsOf: try XCTUnwrap(store.fileURL(item))), bytes)
    }

    func testASharedFileThatIsNotAPictureIsRefused() throws {
        let store = try OutboxStore(root: root.appendingPathComponent("Outbox"))
        let shared = root.appendingPathComponent("notes.txt")
        try Data("hello".utf8).write(to: shared)
        XCTAssertThrowsError(try SharedCapture.keepImage(file: shared, in: store)) { XCTAssertEqual($0 as? SharedCapture.Failure, .notAnImage) }
        XCTAssertTrue(store.items.isEmpty)
        XCTAssertNil(try SharedCapture.keepText("  \n", in: store))
    }
}
