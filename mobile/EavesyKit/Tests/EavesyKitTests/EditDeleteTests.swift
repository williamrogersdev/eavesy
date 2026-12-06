import SQLite3
import XCTest
@testable import EavesyKit

/// A clock tests move by hand.
final class Clock: @unchecked Sendable {
    private let lock = NSLock()
    private var current = Date(timeIntervalSince1970: 1_000_000)
    var now: Date { lock.withLock { current } }
    func advance(_ seconds: TimeInterval) { lock.withLock { current = current.addingTimeInterval(seconds) } }
}

final class EditDeleteTests: XCTestCase {
    private var root: URL!
    private var outbox: OutboxStore!
    private var library: LibraryStore!
    private var media: MediaCache!
    private var server: FakeServer!
    private var clock: Clock!

    override func setUpWithError() throws {
        root = FileManager.default.temporaryDirectory.appendingPathComponent("eavesy-\(UUID().uuidString)")
        outbox = try OutboxStore(root: root.appendingPathComponent("Outbox"))
        library = try LibraryStore(url: root.appendingPathComponent("library.sqlite"))
        media = MediaCache(root: root.appendingPathComponent("Media"))
        server = FakeServer()
        clock = Clock()
    }

    override func tearDown() {
        library = nil
        try? FileManager.default.removeItem(at: root)
    }

    private var api: EavesyAPI {
        EavesyAPI(base: URL(string: "https://eavesy.test")!, transport: server) { "eavesy_device_test" }
    }

    private func writer() -> LibraryWriter {
        let clock = clock!
        return LibraryWriter(library: library, outbox: outbox, api: api, media: media, now: { clock.now })
    }

    private func change(_ type: String, _ id: String, kind: String, clientId: String? = nil, updatedAt: Double = 2_000, deleted: Bool = false, meeting: Bool? = nil, source: String? = nil) -> LibraryChange {
        LibraryChange(type: type, id: id, clientId: clientId, kind: kind, title: "Title \(id)", preview: nil, contentType: nil, bytes: nil, durationSec: 60,
                      createdAt: 1_000, updatedAt: updatedAt, deletedAt: deleted ? updatedAt : nil, hasThumb: nil, deviceName: nil, thisDevice: nil,
                      source: source, meeting: meeting)
    }

    private func pastTheUndoWindow() {
        clock.advance(LibraryWriter.undoWindow + 1)
    }

    // MARK: Meetings

    func testTheFeedSaysWhichRecordingsAreMeetings() throws {
        let page = """
        {"items":[
          {"type":"session","id":"m1","clientId":null,"kind":"recording","title":"Standup","preview":null,"contentType":null,"bytes":null,"durationSec":60,
           "createdAt":1000,"updatedAt":2000,"deletedAt":null,"hasThumb":false,"deviceName":"Mac","thisDevice":false,"source":"desktop","meeting":true},
          {"type":"session","id":"v1","clientId":null,"kind":"recording","title":"Idea","preview":null,"contentType":null,"bytes":null,"durationSec":3000,
           "createdAt":1001,"updatedAt":2001,"deletedAt":null,"hasThumb":false,"deviceName":null,"thisDevice":true,"source":"ios","meeting":false}
        ],"cursor":"c1","more":false}
        """
        let decoded = try JSONDecoder().decode(ChangePage.self, from: Data(page.utf8))
        try library.apply(decoded.items, cursor: decoded.cursor)

        XCTAssertTrue(try XCTUnwrap(library.item("session:m1")).isMeeting)
        // A long recording is a voice note unless the account says otherwise.
        XCTAssertFalse(try XCTUnwrap(library.item("session:v1")).isMeeting)
        XCTAssertEqual(library.page(.meetings).map(\.id), ["session:m1"])
        XCTAssertEqual(library.page(.voice).map(\.id), ["session:v1"])
    }

    func testAnOlderServerWithoutTheFlagStillMarksBotRecordings() throws {
        try library.apply([change("session", "b1", kind: "recording", source: "bot"), change("session", "p1", kind: "recording")], cursor: "c")
        XCTAssertEqual(library.page(.meetings).map(\.id), ["session:b1"])
    }

    func testALibraryFromTheLastBuildIsUpgradedAndReadsTheFeedAgain() throws {
        let url = root.appendingPathComponent("library.sqlite")
        try library.apply([change("session", "m1", kind: "recording")], cursor: "c9")
        library = nil
        // Turn the file back into what the previous build wrote.
        var db: OpaquePointer?
        XCTAssertEqual(sqlite3_open(url.path, &db), SQLITE_OK)
        XCTAssertEqual(sqlite3_exec(db, "DROP TABLE pending; ALTER TABLE items DROP COLUMN meeting; PRAGMA user_version = 1;", nil, nil, nil), SQLITE_OK)
        sqlite3_close(db)

        library = try LibraryStore(url: url)

        XCTAssertNil(library.cursor, "the feed is read again so every row learns whether it is a meeting")
        XCTAssertEqual(library.page().map(\.id), ["session:m1"], "what was there stays on screen meanwhile")
        library.queueDelete("session:m1", due: Date())
        XCTAssertEqual(library.pending.count, 1)
    }

    // MARK: Deleting

    func testADeleteHidesTheRowAtOnceAndUndoBringsItBack() async throws {
        try library.apply([change("capture", "n1", kind: "note"), change("capture", "p1", kind: "photo")], cursor: "c")
        let writer = writer()

        writer.delete(try XCTUnwrap(library.item("capture:n1")))
        XCTAssertEqual(library.page().map(\.id), ["capture:p1"])
        XCTAssertEqual(library.count, 1)

        // Inside the undo window nothing is sent.
        let early = try await writer.flush()
        XCTAssertEqual(early, [])
        XCTAssertTrue(server.calls.isEmpty)

        XCTAssertTrue(writer.undoDelete("capture:n1"))
        XCTAssertEqual(Set(library.page().map(\.id)), ["capture:n1", "capture:p1"])
        pastTheUndoWindow()
        _ = try await writer.flush()
        XCTAssertTrue(server.calls.isEmpty)
    }

    func testADeleteIsSentAfterTheUndoWindowToTheRouteForItsKind() async throws {
        try library.apply([change("capture", "n1", kind: "note"), change("session", "m1", kind: "recording")], cursor: "c")
        media.write(Data("thumb".utf8), to: media.thumbURL("capture:n1"))
        let writer = writer()
        writer.delete(try XCTUnwrap(library.item("capture:n1")))
        writer.delete(try XCTUnwrap(library.item("session:m1")))

        pastTheUndoWindow()
        _ = try await writer.flush()

        XCTAssertEqual(Set(server.calls.map { "\($0.method) \($0.path)" }), ["DELETE /api/devices/captures/n1", "DELETE /api/devices/sessions/m1"])
        XCTAssertNil(library.item("capture:n1"))
        XCTAssertNil(library.item("session:m1"))
        XCTAssertTrue(library.pending.isEmpty)
        XCTAssertFalse(media.has(media.thumbURL("capture:n1")))
        XCTAssertFalse(writer.undoDelete("capture:n1"), "too late once it went")
    }

    func testADeleteSentWhileOfflineWaitsAndOneAlreadyGoneIsDone() async throws {
        try library.apply([change("capture", "n1", kind: "note")], cursor: "c")
        let online = Flag(false)
        server.respond = { _ in online.value ? (404, #"{"error":"not found"}"#) : (0, "") }
        let writer = writer()
        writer.delete(try XCTUnwrap(library.item("capture:n1")))
        pastTheUndoWindow()

        _ = try await writer.flush()
        XCTAssertEqual(library.pending.first?.attempts, 1)
        XCTAssertEqual(library.page().count, 0, "still hidden while it waits")

        online.set(true)
        clock.advance(60)
        _ = try await writer.flush()
        XCTAssertTrue(library.pending.isEmpty)
        XCTAssertNil(library.item("capture:n1"))
    }

    func testARefusedDeleteBringsTheRowBackAndSaysSo() async throws {
        try library.apply([change("session", "m1", kind: "recording")], cursor: "c")
        server.respond = { _ in (409, #"{"error":"not_finished"}"#) }
        let writer = writer()
        writer.delete(try XCTUnwrap(library.item("session:m1")))
        pastTheUndoWindow()

        let outcomes = try await writer.flush()

        XCTAssertEqual(outcomes, [.refused(title: "Title m1", message: "not_finished (409)")])
        XCTAssertEqual(library.page().map(\.id), ["session:m1"])
    }

    func testADeleteFromAnotherDeviceClearsOneWaitingHere() throws {
        try library.apply([change("capture", "n1", kind: "note")], cursor: "c")
        library.queueDelete("capture:n1", due: Date().addingTimeInterval(5))
        try library.apply([change("capture", "n1", kind: "note", updatedAt: 3_000, deleted: true)], cursor: "c2")
        XCTAssertTrue(library.pending.isEmpty)
    }

    // MARK: Editing

    func testAnEditShowsAtOnceAndGoesUpWithTheTimeItStartedFrom() async throws {
        try library.apply([change("capture", "n1", kind: "note", clientId: "AAA-1", updatedAt: 2_000)], cursor: "c")
        library.setBody("Old text", for: "capture:n1")
        server.respond = { _ in (200, #"{"id":"n1","updatedAt":5000}"#) }
        let writer = writer()

        writer.edit(try XCTUnwrap(library.item("capture:n1")), text: "Shopping\nmilk, eggs")
        let shown = try XCTUnwrap(library.item("capture:n1"))
        XCTAssertEqual(shown.body, "Shopping\nmilk, eggs")
        XCTAssertEqual(shown.title, "Shopping")
        XCTAssertEqual(library.search("eggs").map(\.id), [], "search follows the account's copy until it has the edit")

        clock.advance(1)
        _ = try await writer.flush()

        let call = try XCTUnwrap(server.calls.first)
        XCTAssertEqual(call.method, "PUT")
        XCTAssertEqual(call.path, "/api/devices/captures")
        XCTAssertEqual(call.headers["x-client-capture-id"], "aaa-1")
        XCTAssertEqual(call.headers["x-if-updated-at"], "2000")
        XCTAssertEqual(call.headers["content-type"], "text/markdown")
        XCTAssertEqual(String(decoding: call.body, as: UTF8.self), "Shopping\nmilk, eggs")
        let saved = try XCTUnwrap(library.item("capture:n1"))
        XCTAssertEqual(saved.updatedAt, 5_000)
        XCTAssertEqual(saved.body, "Shopping\nmilk, eggs")
        XCTAssertTrue(library.pending.isEmpty)
        // The feed's copy of the same change keeps the text: nothing to read again.
        try library.apply([change("capture", "n1", kind: "note", clientId: "AAA-1", updatedAt: 5_000)], cursor: "c2")
        XCTAssertEqual(library.item("capture:n1")?.body, "Shopping\nmilk, eggs")
    }

    func testTwoEditsBeforeSendingKeepTheFirstStartingPoint() async throws {
        try library.apply([change("capture", "n1", kind: "note", clientId: "c-1", updatedAt: 2_000)], cursor: "c")
        let writer = writer()
        writer.edit(try XCTUnwrap(library.item("capture:n1")), text: "One")
        // The page shows the row with the edit, but its change time is still the account's.
        writer.edit(try XCTUnwrap(library.item("capture:n1")), text: "Two")
        clock.advance(1)
        _ = try await writer.flush()
        XCTAssertEqual(server.calls.count, 1)
        XCTAssertEqual(server.calls.first?.headers["x-if-updated-at"], "2000")
        XCTAssertEqual(String(decoding: server.calls[0].body, as: UTF8.self), "Two")
    }

    func testAnEditOfANoteChangedElsewhereKeepsBothTexts() async throws {
        try library.apply([change("capture", "n1", kind: "note", clientId: "c-1", updatedAt: 2_000)], cursor: "c")
        library.setBody("Theirs", for: "capture:n1")
        server.respond = { _ in (409, #"{"error":"conflict","updatedAt":3000}"#) }
        let writer = writer()
        writer.edit(try XCTUnwrap(library.item("capture:n1")), text: "Mine\nwith more")
        clock.advance(1)

        let outcomes = try await writer.flush()

        XCTAssertEqual(outcomes, [.keptBoth(title: "Mine")])
        XCTAssertTrue(library.pending.isEmpty)
        XCTAssertNil(library.item("capture:n1")?.body, "the account's copy is read again")
        let copy = try XCTUnwrap(outbox.items.first)
        XCTAssertEqual(copy.kind, .note)
        XCTAssertEqual(copy.text, "Mine\nwith more")
        XCTAssertEqual(copy.state, .pending)
    }

    func testAnEditOfANoteDeletedElsewhereIsKeptAsANewNote() async throws {
        try library.apply([change("capture", "n1", kind: "note", clientId: "c-1")], cursor: "c")
        server.respond = { _ in (404, #"{"error":"not found"}"#) }
        let writer = writer()
        writer.edit(try XCTUnwrap(library.item("capture:n1")), text: "Keep me")
        clock.advance(1)
        let outcomes = try await writer.flush()
        XCTAssertEqual(outcomes, [.keptBoth(title: "Keep me")])
        XCTAssertEqual(outbox.items.map(\.text), ["Keep me"])
    }

    func testAnEditWaitsOutAnOutageAndARevokedTokenStopsTheRun() async throws {
        try library.apply([change("capture", "n1", kind: "note", clientId: "c-1")], cursor: "c")
        server.respond = { _ in (0, "") }
        let writer = writer()
        writer.edit(try XCTUnwrap(library.item("capture:n1")), text: "Later")
        clock.advance(1)
        _ = try await writer.flush()
        XCTAssertEqual(library.pending.first?.attempts, 1)
        XCTAssertEqual(library.item("capture:n1")?.body, "Later")

        server.respond = { _ in (401, "{}") }
        clock.advance(60)
        do {
            _ = try await writer.flush()
            XCTFail("expected unauthorized")
        } catch APIError.unauthorized {}
        XCTAssertEqual(library.pending.count, 1, "nothing is lost while signed out")
    }

    func testAudioStreamsFromTheDeviceRouteWithTheToken() throws {
        let audio = try XCTUnwrap(api.audio(recordingId: "meet_1"))
        XCTAssertEqual(audio.url.absoluteString, "https://eavesy.test/api/devices/sessions/meet_1/audio")
        XCTAssertEqual(audio.headers, ["Authorization": "Bearer eavesy_device_test"])
        XCTAssertNil(EavesyAPI(base: URL(string: "https://eavesy.test")!, transport: server) { nil }.audio(recordingId: "m"))
    }
}

final class AudioTimelineTests: XCTestCase {
    private let minutes = AudioTimeline(whole: false, parts: [
        .init(index: 1, offsetMs: 60_000, durationMs: 60_000),
        .init(index: 0, offsetMs: 0, durationMs: 60_000),
        .init(index: 2, offsetMs: 120_000, durationMs: 30_000),
    ])

    func testATimeIsFoundInItsMinute() {
        XCTAssertEqual(minutes.duration, 150)
        XCTAssertEqual(minutes.locate(0).position, 0)
        XCTAssertEqual(minutes.locate(59.5).position, 0)
        XCTAssertEqual(minutes.locate(60).position, 1)
        let late = minutes.locate(130)
        XCTAssertEqual(late.position, 2)
        XCTAssertEqual(late.within, 10, accuracy: 0.001)
        XCTAssertEqual(minutes.time(position: 2, within: 10), 130, accuracy: 0.001)
    }

    func testPastTheEndIsTheEndAndBeforeTheStartIsTheStart() {
        let end = minutes.locate(999)
        XCTAssertEqual(end.position, 2)
        XCTAssertEqual(end.within, 30, accuracy: 0.001)
        XCTAssertEqual(minutes.locate(-5).within, 0)
    }

    func testOneFileIsPlayedAsItIs() {
        let whole = AudioTimeline(whole: true, parts: [])
        XCTAssertNil(whole.duration)
        XCTAssertFalse(whole.isEmpty)
        XCTAssertEqual(whole.locate(42).within, 42)
        XCTAssertTrue(AudioTimeline(whole: false, parts: []).isEmpty)
    }

    func testThePartsListIsReadFromTheAccount() async throws {
        let server = FakeServer()
        server.respond = { _ in (200, #"{"whole":false,"parts":[{"index":0,"offsetMs":0,"durationMs":61000}]}"#) }
        let api = EavesyAPI(base: URL(string: "https://eavesy.test")!, transport: server) { "t" }
        let timeline = try await api.audioParts(recordingId: "m1")
        XCTAssertEqual(server.calls.first?.path, "/api/devices/sessions/m1/audio?parts=1")
        XCTAssertEqual(timeline.parts.count, 1)
        XCTAssertEqual(api.audio(recordingId: "m1", part: 3)?.url.absoluteString, "https://eavesy.test/api/devices/sessions/m1/audio?part=3")
    }
}
