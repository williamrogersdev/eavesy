import XCTest
@testable import SwiftAudio

final class MacPointerTests: XCTestCase {
    // Put together here, so no scanner takes them for real ones.
    private let anthropic = "sk-ant-" + "api03-R2D2c3poBB8Lando9f2c"
    private let cloudflare = "v8Kq2ZpLw4" + "Rt7NxYb3Mc" + "9QdFh6Js1G" + "a5Ue0PoTiL"

    func testKeysAreToldByTheirShape() {
        for key in [anthropic, cloudflare, "ghp_" + "abcdefghij0123456789", "AKIA" + "ABCDEFGHIJKLMNOP"] {
            XCTAssertEqual(MacPolicy.keys(in: "Your key: \(key)"), [key])
            XCTAssertEqual(MacPolicy.keys(in: "\(key)."), [key])
        }
        for text in ["sk-ant-api03-R2D2c3poBB8…9f2c", "sk-ant-api03-R2D2c3poBB8...9f2c", "Create API key", "My-Vacation-Photos-From-Summer-2026",
                     "https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/edit", "54368022835bf377adee1171449d512172925e68",
                     "desk-with-a-very-long-descriptive-name"] {
            XCTAssertEqual(MacPolicy.keys(in: text), [], text)
        }
    }

    func testAFingerprintGivesNothingUsefulAway() throws {
        XCTAssertEqual(MacPolicy.fingerprint(anthropic), "sk-a…9f2c")
        for password in ["hunter2", "correct horse battery staple"] { XCTAssertNil(MacPolicy.fingerprint(password)) }
    }

    @MainActor func testAHeldSecretIsForOneAgentAndHiddenFromAll() throws {
        let secrets = MacSecrets(), job = UUID()
        let held = try secrets.keep("hunter2 rocks", called: "“Password”", from: "example.com", job: job, agent: "Codex", folder: "site")
        XCTAssertEqual(secrets.find(held.id, agent: "Codex", folder: "site")?.value, "hunter2 rocks")
        XCTAssertNil(secrets.find(held.id, agent: "Claude", folder: "site"))
        XCTAssertNil(secrets.find(held.id, agent: "Codex", folder: nil))
        XCTAssertEqual(secrets.hide("Value hunter2 rocks, \(anthropic)"), "Value [hidden], [hidden]")
        // With full access an agent sees keys, but still not what Eavesy is holding for it.
        XCTAssertEqual(secrets.hide("Value hunter2 rocks, \(anthropic)", keys: false), "Value [hidden], \(anthropic)")
        // Once its task ends it can't be used, and still isn't shown.
        secrets.end(job)
        XCTAssertNil(secrets.find(held.id, agent: "Codex", folder: "site"))
        XCTAssertEqual(secrets.hide("hunter2 rocks"), "[hidden]")
        secrets.clear()
        XCTAssertEqual(secrets.hide("hunter2 rocks"), "hunter2 rocks")
        for shown in ["", "abc", "••••••••", "sk-ant-…9f2c"] {
            XCTAssertThrowsError(try secrets.keep(shown, called: "x", from: "y", job: job, agent: "Codex", folder: nil), shown)
        }
    }

    @MainActor func testAgentsHoldTheSameSecretApart() throws {
        let secrets = MacSecrets(), first = UUID(), second = UUID()
        func keep(_ value: String, _ job: UUID, _ agent: String) throws -> UUID {
            try secrets.keep(value, called: "“Key”", from: "example.com", job: job, agent: agent, folder: nil).id
        }
        let codex = try keep("hunter2 rocks", first, "Codex")
        XCTAssertEqual(try keep("hunter2 rocks", first, "Codex"), codex)
        let claude = try keep("hunter2 rocks", second, "Claude")
        XCTAssertNotNil(secrets.find(codex, agent: "Codex", folder: nil))
        secrets.end(second)
        XCTAssertNil(secrets.find(claude, agent: "Claude", folder: nil))
        XCTAssertNotNil(secrets.find(codex, agent: "Codex", folder: nil))
    }

    @MainActor func testOnlySecretsInUseCountToTheLimit() throws {
        let secrets = MacSecrets()
        func fill(_ job: UUID, _ word: String) throws {
            for number in 1...8 { _ = try secrets.keep("\(word) \(number)", called: "x", from: "y", job: job, agent: "Codex", folder: nil) }
        }
        let over = UUID(), open = UUID()
        try fill(over, "hunter")
        XCTAssertThrowsError(try secrets.keep("one more", called: "x", from: "y", job: open, agent: "Codex", folder: nil))
        secrets.end(over)
        try fill(open, "gatherer")
        XCTAssertEqual(secrets.hide("hunter 1, gatherer 1"), "[hidden], [hidden]")
    }

    @MainActor func testASecretIsHiddenInsideLongerTextToo() throws {
        let secrets = MacSecrets(), job = UUID()
        for value in ["sunrise-48", "sunrise-48-late"] { _ = try secrets.keep(value, called: "x", from: "y", job: job, agent: "Codex", folder: nil) }
        XCTAssertEqual(secrets.hide("IDsunrise-48X, sunrise-48-late"), "ID[hidden]X, [hidden]")
        XCTAssertThrowsError(try secrets.keep("4821", called: "x", from: "y", job: job, agent: "Codex", folder: nil))
    }

    func testTypingSplitsBetweenCharacters() {
        let text = String(repeating: "a", count: 15) + "👩‍👩‍👧é" + String(repeating: "z", count: 40)
        let parts = MacPolicy.keystrokes(text)
        XCTAssertEqual(parts.map { String(utf16CodeUnits: $0, count: $0.count) }.joined(), text)
        XCTAssertEqual(parts.map(\.count).max(), 16)
        XCTAssertEqual(parts[0].count, 15)
        XCTAssertEqual(MacPolicy.keystrokes(""), [])
    }

    func testAViewNamesSecretsWithoutThem() throws {
        var view = MacWindow(title: "Keys")
        XCTAssertTrue(view.add(MacSecretSpot(kind: .value, label: "sk-a…9f2c", filled: true)))
        XCTAssertTrue(view.add(MacSecretSpot(kind: .field, label: "Password", filled: false)))
        for access in [MacAccess.look, .use] {
            let rows = try XCTUnwrap(view.result(access)["secrets"] as? [[String: Any]])
            XCTAssertEqual(rows.compactMap { $0["kind"] as? String }, ["value", "field"])
            XCTAssertEqual(rows.compactMap { $0["filled"] as? Bool }, [true, false])
        }
        XCTAssertNil(MacWindow(title: "None").result(.use)["secrets"])
    }

    func testAGuideSaysWhatToDo() throws {
        let guide = try MacGuide(note: "Copy\u{202e} this\nkey", until: "copied")
        XCTAssertEqual(guide.note, "Copy this key")
        XCTAssertEqual(guide.until, .copied)
        XCTAssertEqual(try MacGuide(note: "Sign in", until: nil).until, .done)
        for (note, until) in [(nil, nil), (" ", nil), (String(repeating: "x", count: 141), nil), ("Go", "soon")] as [(String?, String?)] {
            XCTAssertThrowsError(try MacGuide(note: note, until: until))
        }
    }

    func testTheNoteNeverCoversWhatItPointsAt() {
        let area = CGRect(x: 0, y: 0, width: 1400, height: 800), size = CGSize(width: 300, height: 160)
        let targets = [CGRect(x: 100, y: 400, width: 200, height: 30), CGRect(x: 1200, y: 400, width: 150, height: 30), CGRect(x: 100, y: 700, width: 1200, height: 30),
                       CGRect(x: 100, y: 40, width: 1200, height: 30), CGRect(x: 2, y: 2, width: 20, height: 20), CGRect(x: 1378, y: 778, width: 20, height: 20)]
        for target in targets {
            let place = MacPointing.place(size, beside: target, in: area)
            XCTAssertTrue(area.contains(place.note), "\(target)")
            XCTAssertFalse(place.note.intersects(target), "\(target)")
            XCTAssertTrue(target.insetBy(dx: -1, dy: -1).contains(place.to), "\(target)")
        }
        // Something as big as the screen still gets its note on the screen.
        XCTAssertTrue(area.contains(MacPointing.place(size, beside: area, in: area).note))
        let moved = MacPointing.place(size, beside: targets[0], in: area).moved(by: CGPoint(x: 10, y: 20))
        XCTAssertEqual(moved.to, CGPoint(x: 290, y: 395))
    }

    /// Puts the real arrow and note up for a moment.
    @MainActor func testTheArrowGoesUpAndAway() throws {
        guard let screen = NSScreen.screens.first else { throw XCTSkip("No screen here.") }
        let pointer = MacPointer()
        pointer.start()
        let guide = try MacGuide(note: "Click Create Key", until: "press")
        XCTAssertTrue(pointer.show(guide, from: "Claude Code", at: CGRect(x: screen.frame.midX, y: screen.frame.midY, width: 80, height: 24)) { _ in })
        XCTAssertFalse(pointer.show(guide, from: "Claude Code", at: CGRect(x: -90_000, y: 0, width: 80, height: 24)) { _ in })
        XCTAssertFalse(pointer.pressed)
        pointer.stop()
    }
}
