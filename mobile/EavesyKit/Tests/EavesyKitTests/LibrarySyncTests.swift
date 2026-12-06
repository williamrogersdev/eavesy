import CoreGraphics
import ImageIO
import UniformTypeIdentifiers
import XCTest
@testable import EavesyKit

final class LibrarySyncTests: XCTestCase {
    private var root: URL!
    private var outbox: OutboxStore!
    private var library: LibraryStore!
    private var media: MediaCache!
    private var server: FakeServer!

    override func setUpWithError() throws {
        root = FileManager.default.temporaryDirectory.appendingPathComponent("eavesy-\(UUID().uuidString)")
        outbox = try OutboxStore(root: root.appendingPathComponent("Outbox"))
        library = try LibraryStore(url: root.appendingPathComponent("library.sqlite"))
        media = MediaCache(root: root.appendingPathComponent("Media"))
        server = FakeServer()
    }

    override func tearDown() {
        library = nil
        try? FileManager.default.removeItem(at: root)
    }

    private var api: EavesyAPI {
        EavesyAPI(base: URL(string: "https://eavesy.test")!, transport: server) { "eavesy_device_test" }
    }

    private func sync() -> LibrarySync {
        LibrarySync(library: library, outbox: outbox, api: api, media: media)
    }

    private func row(_ type: String, _ id: String, kind: String, title: String = "T", updated: Int = 2_000, deleted: Bool = false, clientId: String? = nil) -> String {
        """
        {"type":"\(type)","id":"\(id)","clientId":\(clientId.map { "\"\($0)\"" } ?? "null"),"kind":"\(kind)","title":"\(title)","preview":null,
        "contentType":null,"bytes":null,"durationSec":null,"createdAt":1000,"updatedAt":\(updated),"deletedAt":\(deleted ? "\(updated)" : "null"),
        "hasThumb":false,"deviceName":null,"thisDevice":false,"source":null}
        """
    }

    private func jpeg() throws -> Data {
        let context = try XCTUnwrap(CGContext(data: nil, width: 1_200, height: 900, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        context.setFillColor(CGColor(red: 0.2, green: 0.5, blue: 0.7, alpha: 1))
        context.fill(CGRect(x: 0, y: 0, width: 1_200, height: 900))
        let out = NSMutableData()
        let destination = try XCTUnwrap(CGImageDestinationCreateWithData(out, UTType.jpeg.identifier as CFString, 1, nil))
        CGImageDestinationAddImage(destination, try XCTUnwrap(context.makeImage()), nil)
        XCTAssertTrue(CGImageDestinationFinalize(destination))
        return out as Data
    }

    func testAFirstSyncShowsTheNewestThenReadsTheWholeFeed() async throws {
        let page1 = "{\"items\":[\(row("capture", "n1", kind: "note"))],\"cursor\":\"c1\",\"more\":true}"
        let page2 = "{\"items\":[\(row("session", "m1", kind: "recording"))],\"cursor\":\"c2\",\"more\":false}"
        server.respond = { call in
            if call.path.hasPrefix("/api/sessions?all=1") { return (200, #"{"items":[{"id":"m9","title":"Newest","startedAt":9000,"durationSec":10,"source":"ios","deviceName":null,"thisDevice":true}]}"#) }
            if call.path.hasPrefix("/api/devices/captures?all=1") { return (200, #"{"items":[]}"#) }
            if call.path == "/api/devices/changes?limit=200" { return (200, page1) }
            if call.path == "/api/devices/changes?limit=200&cursor=c1" { return (200, page2) }
            return (500, "{}")
        }

        let changed = try await sync().pull()

        XCTAssertTrue(changed)
        XCTAssertEqual(library.cursor, "c2")
        XCTAssertEqual(Set(library.page().map(\.id)), ["session:m9", "capture:n1", "session:m1"])
        XCTAssertEqual(server.calls.filter { $0.path.hasPrefix("/api/devices/changes") }.count, 2)
    }

    func testALaterSyncStartsAtTheCursorAndRemovesWhatWasDeleted() async throws {
        try library.apply([], cursor: "c5")
        try library.seed([LibraryChange(type: "capture", id: "gone", clientId: nil, kind: "screenshot", title: "S", preview: nil, contentType: nil, bytes: nil,
                                        durationSec: nil, createdAt: 1, updatedAt: 1, deletedAt: nil, hasThumb: nil, deviceName: nil, thisDevice: nil, source: nil)])
        media.write(Data("thumb".utf8), to: media.thumbURL("capture:gone"))
        let page = "{\"items\":[\(row("capture", "gone", kind: "screenshot", deleted: true))],\"cursor\":\"c6\",\"more\":false}"
        server.respond = { _ in (200, page) }

        try await sync().pull()

        XCTAssertEqual(server.calls.map(\.path), ["/api/devices/changes?limit=200&cursor=c5"])
        XCTAssertNil(library.item("capture:gone"))
        XCTAssertFalse(media.has(media.thumbURL("capture:gone")))
    }

    func testAServerThatSaysMoreWithoutMovingOnIsNotAskedForever() async throws {
        try library.apply([], cursor: "stuck")
        server.respond = { _ in (200, #"{"items":[],"cursor":"stuck","more":true}"#) }
        try await sync().pull()
        XCTAssertEqual(server.calls.count, 1)
    }

    func testAnOutboxItemTheAccountHasLeavesTheOutboxAndKeepsItsPicture() async throws {
        var picture = try outbox.addImage(try jpeg(), contentType: "image/jpeg", kind: .photo)
        picture = try XCTUnwrap(try outbox.update(picture.id) { $0.state = .synced; $0.remoteId = "p1" })
        var note = try outbox.addNote("Milk\nand eggs")
        note = try XCTUnwrap(try outbox.update(note.id) { $0.state = .synced; $0.remoteId = "n1" })
        let waiting = try outbox.addNote("not sent yet")

        try library.apply([], cursor: "c1")
        let rows = [row("capture", "p1", kind: "photo", clientId: picture.id.uuidString.lowercased()), row("capture", "n1", kind: "note", title: "Milk", clientId: note.id.uuidString.lowercased())]
        let page = "{\"items\":[\(rows.joined(separator: ","))],\"cursor\":\"c2\",\"more\":false}"
        server.respond = { _ in (200, page) }

        try await sync().pull()

        XCTAssertEqual(outbox.items.map(\.id), [waiting.id])
        XCTAssertFalse(FileManager.default.fileExists(atPath: outbox.folder(for: picture.id).path))
        XCTAssertTrue(media.has(media.thumbURL("capture:p1")))
        XCTAssertTrue(media.has(media.originalURL("capture:p1")))
        XCTAssertEqual(library.item("capture:n1")?.body, "Milk\nand eggs")
        XCTAssertEqual(library.search("eggs").map(\.id), ["capture:n1"])
    }

    func testAnItemTheFeedHasNotReturnedYetStaysInTheOutbox() async throws {
        var note = try outbox.addNote("just sent")
        note = try XCTUnwrap(try outbox.update(note.id) { $0.state = .synced; $0.remoteId = "n1" })
        try library.apply([], cursor: "c1")
        server.respond = { _ in (200, #"{"items":[],"cursor":"c1","more":false}"#) }
        try await sync().pull()
        XCTAssertEqual(outbox.items.map(\.id), [note.id])
    }

    func testOfflineChangesNothing() async throws {
        try library.apply([], cursor: "c1")
        server.respond = { _ in (0, "") }
        do {
            try await sync().pull()
            XCTFail("expected a network error")
        } catch {}
        XCTAssertEqual(library.cursor, "c1")
    }

    // MARK: Sending a picture

    func testAPictureGoesUpWithItsModeThenItsSmallPicture() async throws {
        let item = try outbox.addImage(try jpeg(), contentType: "image/jpeg", kind: .photo)
        server.respond = { call in call.method == "POST" ? (200, #"{"id":"p1"}"#) : (200, "{}") }

        _ = await SyncEngine(store: outbox, api: api).drain()

        let calls = server.calls
        XCTAssertEqual(calls.map { "\($0.method) \($0.path)" }, ["POST /api/devices/captures", "PUT /api/devices/captures/p1/thumb"])
        XCTAssertEqual(calls[0].headers["x-capture-mode"], "photo")
        XCTAssertEqual(calls[1].headers["content-type"], "image/jpeg")
        XCTAssertLessThan(calls[1].body.count, 250_000)
        XCTAssertEqual(outbox.item(item.id)?.state, .synced)
    }

    func testARetryThatOnlyOwesTheSmallPictureDoesNotSendTheImageAgain() async throws {
        let item = try outbox.addImage(try jpeg(), contentType: "image/jpeg", kind: .screenshot)
        server.respond = { call in call.method == "POST" ? (200, #"{"id":"p1"}"#) : (0, "") }
        let clock = Date(timeIntervalSince1970: 1_800_000_000)
        _ = await SyncEngine(store: outbox, api: api) { clock }.drain()
        XCTAssertEqual(outbox.item(item.id)?.state, .pending)
        XCTAssertEqual(outbox.item(item.id)?.remoteId, "p1")

        server.respond = { _ in (200, "{}") }
        _ = await SyncEngine(store: outbox, api: api) { clock.addingTimeInterval(600) }.drain()

        XCTAssertEqual(server.calls.filter { $0.method == "POST" }.count, 1)
        XCTAssertEqual(outbox.item(item.id)?.state, .synced)
    }

    func testAServerWithoutThumbnailsStillTakesThePicture() async throws {
        let item = try outbox.addImage(try jpeg(), contentType: "image/jpeg", kind: .photo)
        server.respond = { call in call.method == "POST" ? (200, #"{"id":"p1"}"#) : (404, #"{"error":"not found"}"#) }
        _ = await SyncEngine(store: outbox, api: api).drain()
        XCTAssertEqual(outbox.item(item.id)?.state, .synced)
    }

    func testAnItemSavedByAnEarlierBuildStillLoads() throws {
        let old = #"{"id":"6F0E0B9C-6E0B-4B8E-9A55-0E4C0B6B7A11","kind":"note","title":"Old","createdAt":700000000,"state":"pending","file":"note.md","contentType":"text/markdown","text":"Old","segments":[],"durationMs":0,"finalized":false,"attempts":0}"#
        let item = try JSONDecoder().decode(OutboxItem.self, from: Data(old.utf8))
        XCTAssertNil(item.thumbUploaded)
        XCTAssertEqual(item.title, "Old")
    }
}
