import XCTest
@testable import EavesyKit

final class LibraryTests: XCTestCase {
    private var url: URL!
    private var library: LibraryStore!

    override func setUpWithError() throws {
        url = FileManager.default.temporaryDirectory.appendingPathComponent("eavesy-\(UUID().uuidString)/library.sqlite")
        library = try LibraryStore(url: url)
    }

    override func tearDown() {
        library = nil
        try? FileManager.default.removeItem(at: url.deletingLastPathComponent())
    }

    private func change(_ type: String = "capture", _ id: String, kind: String = "note", title: String? = "A note", at created: Double = 1_000,
                        updated: Double? = nil, deleted: Double? = nil, preview: String? = nil, duration: Double? = nil,
                        source: String? = nil, clientId: String? = nil, meeting: Bool? = nil) -> LibraryChange {
        LibraryChange(type: type, id: id, clientId: clientId, kind: kind, title: title, preview: preview, contentType: nil, bytes: nil,
                      durationSec: duration, createdAt: created, updatedAt: updated ?? created, deletedAt: deleted, hasThumb: nil,
                      deviceName: nil, thisDevice: nil, source: source, meeting: meeting)
    }

    func testAPageOfTheFeedIsStoredWithItsCursor() throws {
        XCTAssertNil(library.cursor)
        try library.apply([change("capture", "a"), change("session", "a", kind: "recording", title: "Standup")], cursor: "c1")
        XCTAssertEqual(library.cursor, "c1")
        XCTAssertEqual(library.count, 2)
        XCTAssertEqual(library.item("session:a")?.kind, .recording)
        XCTAssertEqual(library.item("capture:a")?.kind, .note)
    }

    func testAChangeReplacesWhatWasThereAndADeleteRemovesIt() throws {
        try library.apply([change("capture", "a", title: "First", at: 1_000)], cursor: "c1")
        try library.apply([change("capture", "a", title: "Second", at: 1_000, updated: 2_000)], cursor: "c2")
        XCTAssertEqual(library.item("capture:a")?.title, "Second")
        XCTAssertEqual(library.count, 1)

        let removed = try library.apply([change("capture", "a", at: 1_000, updated: 3_000, deleted: 3_000)], cursor: "c3")
        XCTAssertEqual(removed, ["capture:a"])
        XCTAssertNil(library.item("capture:a"))
        XCTAssertEqual(library.search("second"), [])
    }

    func testADeleteForSomethingNeverSeenIsHarmless() throws {
        try library.apply([change("capture", "ghost", deleted: 5)], cursor: "c1")
        XCTAssertEqual(library.count, 0)
        XCTAssertEqual(library.cursor, "c1")
    }

    func testPagesComeNewestFirstAndContinueAfterTheLastRow() throws {
        // Three made in the same millisecond: the page boundary must not skip or repeat one.
        let changes = (0..<7).map { change("capture", "n\($0)", title: "Note \($0)", at: $0 < 3 ? 5_000 : Double(1_000 + $0)) }
        try library.apply(changes, cursor: "c")
        var seen: [String] = []
        var last: LibraryRow?
        while true {
            let page = library.page(after: last, limit: 2)
            if page.isEmpty { break }
            seen += page.map(\.remoteId)
            last = page.last
        }
        XCTAssertEqual(seen.count, 7)
        XCTAssertEqual(Set(seen).count, 7)
        XCTAssertEqual(Array(seen.suffix(4)), ["n6", "n5", "n4", "n3"])
    }

    func testFiltersSplitVoiceNotesFromMeetings() throws {
        try library.apply([
            change("session", "short", kind: "recording", duration: 40),
            // Length says nothing: a long voice note stays a voice note.
            change("session", "long", kind: "recording", duration: 3_600),
            change("session", "met", kind: "recording", duration: 300, meeting: true),
            change("session", "bot", kind: "recording", duration: 60, source: "bot"),
            change("capture", "note"),
            change("capture", "shot", kind: "screenshot"),
            change("capture", "old", kind: "image"),
            change("capture", "pic", kind: "photo"),
        ], cursor: "c")
        XCTAssertEqual(Set(library.page(.voice).map(\.remoteId)), ["short", "long"])
        XCTAssertEqual(Set(library.page(.meetings).map(\.remoteId)), ["met", "bot"])
        XCTAssertEqual(library.page(.notes).map(\.remoteId), ["note"])
        XCTAssertEqual(Set(library.page(.pictures).map(\.remoteId)), ["shot", "old", "pic"])
        XCTAssertTrue(library.item("session:met")?.isMeeting == true)
        XCTAssertFalse(library.item("session:long")?.isMeeting == true)
        XCTAssertEqual(library.item("capture:old")?.kind, .screenshot)
    }

    func testSearchFindsTitlesPreviewsAndNoteTextAndMatchesWhileTyping() throws {
        try library.apply([
            change("capture", "a", title: "Groceries"),
            change("session", "b", kind: "recording", title: "Standup", preview: "We agreed to ship the pricing page on Friday"),
            change("capture", "c", kind: "screenshot", title: "Screenshot", preview: "Boarding pass LHR to SFO"),
        ], cursor: "c")
        library.setBody("Groceries\noat milk, café filters", for: "capture:a")

        XCTAssertEqual(library.search("pricing").map(\.remoteId), ["b"])
        XCTAssertEqual(library.search("pric").map(\.remoteId), ["b"])
        XCTAssertEqual(library.search("boarding sfo").map(\.remoteId), ["c"])
        XCTAssertEqual(library.search("cafe").map(\.remoteId), ["a"])
        XCTAssertEqual(library.search("oat", filter: .pictures), [])
        XCTAssertEqual(library.search("  "), [])
        // Punctuation in what is typed is not search syntax.
        XCTAssertEqual(library.search("\"pricing\" OR (").map(\.remoteId), [])
        XCTAssertEqual(library.search("pricing-page").map(\.remoteId), ["b"])
    }

    func testSearchReadsATimeAndAKindOutOfWhatWasTyped() throws {
        var utc = Calendar(identifier: .gregorian)
        utc.timeZone = TimeZone(identifier: "UTC")!
        // A Saturday. The week began on Monday 30 November.
        let now = ISO8601DateFormatter().date(from: "2026-12-05T20:00:00Z")!
        func at(_ iso: String) -> Double { ISO8601DateFormatter().date(from: iso)!.timeIntervalSince1970 * 1_000 }
        try library.apply([
            change("session", "met", kind: "recording", title: "Roadmap", at: at("2026-11-24T10:00:00Z"), preview: "We set the pricing tiers", meeting: true),
            change("session", "memo", kind: "recording", title: "Voice note", at: at("2026-11-25T09:00:00Z"), preview: "Water the plants"),
            change("session", "old", kind: "recording", title: "Pricing workshop", at: at("2026-10-02T10:00:00Z"), meeting: true),
            change("session", "now", kind: "recording", title: "Catch-up", at: at("2026-12-04T15:00:00Z"), preview: "pricing again", meeting: true),
            change("capture", "shot", kind: "screenshot", title: "Screenshot", at: at("2026-12-04T16:00:00Z")),
            change("capture", "note", title: "Notes on may flowers", at: at("2026-12-01T16:00:00Z")),
        ], cursor: "c")
        func found(_ text: String, _ filter: LibraryFilter = .all) -> [String] {
            library.search(text, filter: filter, now: now, calendar: utc).map(\.remoteId)
        }

        XCTAssertEqual(found("meetings last week"), ["met"])
        XCTAssertEqual(found("look at the meetings I had last week"), ["met"])
        XCTAssertEqual(found("voice recordings last week"), ["memo"])
        XCTAssertEqual(found("last week"), ["memo", "met"])
        XCTAssertEqual(found("screenshots yesterday"), ["shot"])
        XCTAssertEqual(found("yesterday"), ["shot", "now"])
        XCTAssertEqual(found("pricing this week"), ["now"])
        XCTAssertEqual(Set(found("pricing")), ["old", "met", "now"])
        XCTAssertEqual(found("meetings in october"), ["old"])
        XCTAssertEqual(found("on tuesday"), ["note"])
        XCTAssertEqual(found("last 3 days"), ["shot", "now"])
        // A kind the user picked wins over one they typed.
        XCTAssertEqual(found("meetings last week", .voice), ["memo"])
        // Words that are also a month or a kind in the singular stay words.
        XCTAssertEqual(found("may flowers"), ["note"])
        XCTAssertEqual(found("voice note"), ["memo"])
        // Still typing: nothing is understood yet, so it is a word like any other.
        XCTAssertEqual(found("yesterda"), [])

        XCTAssertEqual(SearchQuery("the who", now: now, calendar: utc).words, ["the", "who"])
        let asked = SearchQuery("What did I talk about a couple of weeks ago?", now: now, calendar: utc)
        XCTAssertEqual(asked.words, ["talk"])
        XCTAssertEqual(asked.since, at("2026-11-18T00:00:00Z"))
        XCTAssertEqual(asked.until, at("2026-11-25T00:00:00Z") - 1)
    }

    func testANotesTextIsKeptUntilTheNoteChanges() throws {
        try library.apply([change("capture", "a", at: 1_000)], cursor: "c1")
        library.setBody("the text", for: "capture:a")
        try library.apply([change("capture", "a", at: 1_000)], cursor: "c2")
        XCTAssertEqual(library.item("capture:a")?.body, "the text")
        try library.apply([change("capture", "a", at: 1_000, updated: 2_000)], cursor: "c3")
        XCTAssertNil(library.item("capture:a")?.body)
    }

    func testItKnowsWhichOfThisPhonesCapturesTheAccountHas() throws {
        try library.apply([change("capture", "a", clientId: "AAAA-1"), change("session", "b", kind: "recording", clientId: "bbbb-2")], cursor: "c")
        XCTAssertEqual(library.known(clientIds: ["aaaa-1", "BBBB-2", "cccc-3"]), ["aaaa-1", "bbbb-2"])
        XCTAssertEqual(library.known(clientIds: []), [])
    }

    func testItSurvivesReopeningAndClearing() throws {
        try library.apply([change("capture", "a")], cursor: "c1")
        library = nil
        library = try LibraryStore(url: url)
        XCTAssertEqual(library.count, 1)
        XCTAssertEqual(library.cursor, "c1")
        library.clear()
        XCTAssertEqual(library.count, 0)
        XCTAssertNil(library.cursor)
    }

    func testAFileItCannotReadIsStartedAgain() throws {
        library = nil
        try Data("this is not a database, not even a little".utf8).write(to: url)
        try? FileManager.default.removeItem(atPath: url.path + "-wal")
        library = try LibraryStore(url: url)
        XCTAssertEqual(library.count, 0)
    }

    func testAFeedPageDecodes() throws {
        let json = """
        {"items":[{"type":"session","id":"m1","clientId":null,"kind":"recording","title":"Standup","preview":null,"contentType":null,
        "bytes":null,"durationSec":61.5,"createdAt":1700000000000,"updatedAt":1700000001000,"deletedAt":null,"hasThumb":false,
        "deviceName":"MacBook","thisDevice":false,"source":"desktop"}],"cursor":"abc","more":true}
        """
        let page = try JSONDecoder().decode(ChangePage.self, from: Data(json.utf8))
        XCTAssertEqual(page.items.first?.key, "session:m1")
        XCTAssertTrue(page.more)
    }
}
