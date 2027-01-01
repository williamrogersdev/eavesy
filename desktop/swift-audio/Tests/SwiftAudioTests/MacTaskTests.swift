import XCTest
@testable import SwiftAudio

final class MacTaskTests: XCTestCase {
    private func press(_ label: String, role: String = "AXButton", subrole: String = "", value: String = "", to address: String? = nil) -> MacControl {
        MacControl(kind: .press, role: role, subrole: subrole, label: label, value: value, address: address.flatMap { URL(string: $0) })
    }

    private func field(_ label: String, value: String = "", subrole: String = "") -> MacControl {
        MacControl(kind: .fill, role: "AXTextField", subrole: subrole, label: label, value: value)
    }

    func testAppsNoAgentGets() {
        for bundle in ["com.apple.Terminal", "com.googlecode.iterm2", "dev.warp.Warp-Stable", "com.microsoft.VSCode", "com.microsoft.VSCodeInsiders",
                       "com.todesktop.230313mzl4w4u92", "com.jetbrains.intellij", "com.1password.1password", "com.apple.keychainaccess",
                       "com.apple.systempreferences", "com.apple.ScriptEditor2", "com.eavesy.desktop", "com.anthropic.claudefordesktop", "com.openai.codex", "COM.APPLE.TERMINAL",
                       "com.google.antigravity", "org.gnu.Emacs", "org.vim.MacVim", "dev.kiro.desktop", "dev.commandline.waveterm", "com.docker.docker",
                       "com.parallels.desktop.console", "com.lemonmojo.RoyalTSX.App", "com.microsoft.rdc.macos", "com.nordsec.nordpass", "org.keepassx.keepassxc"] {
            XCTAssertNotNil(MacPolicy.refusal(bundle: bundle), bundle)
        }
        XCTAssertNotNil(MacPolicy.refusal(bundle: nil))
        // A terminal nobody listed says what it is.
        XCTAssertNotNil(MacPolicy.refusal(bundle: "com.example.term", roles: ["Editor", "Shell"]))
        XCTAssertNil(MacPolicy.refusal(bundle: "com.example.notes", roles: ["Editor", "Viewer"]))
        for bundle in ["com.linear", "com.google.Chrome", "com.apple.Safari", "com.apple.Notes", "com.tinyspeck.slackmacgap"] {
            XCTAssertNil(MacPolicy.refusal(bundle: bundle), bundle)
        }
    }

    func testTheMiddleLevelAsksOnlyForBigSteps() {
        for big in [press("Send"), press("Submit"), press("Publish post"), press("Delete"), press("Invite people"), press("Pay now"), press("Place order"), press("Merge pull request")] {
            XCTAssertEqual(MacPolicy.step(big, at: .bigSteps), .ask, big.label)
        }
        for small in [press("Save"), press("New issue"), press("Bold"), press("Orders", role: "AXLink", to: "https://example.com/orders"), press("Reply"), press("OK"), field("Title", value: "Old")] {
            XCTAssertEqual(MacPolicy.step(small, at: .bigSteps), .run, small.label)
        }
    }

    func testFullAccessNeverAsksAndAskingFirstIsAsBefore() {
        for control in [press("Send"), press("Delete"), press("Pay now"), press("Save"), field("Title", value: "Old")] {
            XCTAssertEqual(MacPolicy.step(control, at: .full), .run, control.label)
            XCTAssertEqual(MacPolicy.step(control, at: .ask), MacPolicy.step(control), control.label)
        }
        XCTAssertNil(MacLevel(rawValue: "everything"))
        XCTAssertEqual(MacLevel(rawValue: "big_steps"), .bigSteps)
    }

    func testOnlyFullAccessSeesSecretFields() {
        let password = field("Password", subrole: "AXSecureTextField")
        var window = MacWindow(title: "Sign in")
        XCTAssertFalse(window.add(password))
        var open = MacWindow(title: "Sign in", open: true)
        XCTAssertTrue(open.add(password))
        XCTAssertNoThrow(try open.control(revision: open.revision, index: 0, value: "x"))
    }

    func testFullAccessSaysWhenItEnds() {
        XCTAssertEqual(MacLasts(rawValue: "eavesy")?.offer("Codex"), "Full access until Eavesy quits")
        XCTAssertEqual(MacLasts(rawValue: "agent")?.offer("Codex"), "Full access until Codex quits")
        XCTAssertEqual(MacLasts.always.offer("Codex"), "Full access, and never ask again")
    }

    func testNoLevelReachesEavesy() {
        XCTAssertTrue(MacPolicy.isEavesy("com.eavesy.desktop"))
        XCTAssertFalse(MacPolicy.isEavesy("com.apple.Terminal"))
        XCTAssertTrue(MacPolicy.asksForMac("com.apple.UserNotificationCenter"))
        XCTAssertFalse(MacPolicy.asksForMac("com.apple.systempreferences"))
        XCTAssertFalse(MacPolicy.asksForMac(nil))
    }

    func testNamesThatDontSayWhatTheyDo() {
        for unclear in ["OK", "Confirm", "Continue", "Weiter", "", "Отправить"] { XCTAssertTrue(MacPolicy.isUnclear(unclear), unclear) }
        for clear in ["Save", "Bold", "New issue"] { XCTAssertFalse(MacPolicy.isUnclear(clear), clear) }
    }

    func testFullAccessTakesAnyShortcut() {
        XCTAssertThrowsError(try MacShortcut(key: "q", with: ["command"]))
        XCTAssertNoThrow(try MacShortcut(key: "q", with: ["command"], anywhere: true))
    }

    func testOnlyMovingAroundRunsByItself() {
        for control in [press("Next"), press("Issues", role: "AXLink", to: "https://example.com/page"), press("Next", role: "AXLink"), press("Next", role: "AXLink", to: "https://example.com/#"), press("Settings", role: "AXRadioButton", subrole: "AXTabButton"),
                        press("Status", role: "AXPopUpButton"), field("Title"), field("Search", value: "old", subrole: "AXSearchField")] {
            XCTAssertEqual(MacPolicy.step(control), .run, control.label)
        }
        // A button Eavesy doesn't know, in any language, is yours to approve.
        for control in [press("Send"), press("Löschen"), press("Frobnicate"), press("Delete project", role: "AXLink", to: "https://example.com/page"), press("Log out", role: "AXLink", to: "https://example.com/page"),
                        press("Issues", role: "AXLink"), press("Выйти", role: "AXLink", to: "https://example.com/logout"),
                        press("Continue", role: "AXLink", to: "https://example.com/checkout"), press("Next", role: "AXLink", to: "https://example.com/logout"), press("Abmelden", role: "AXLink", to: "https://example.com/page"), press("ログアウト", role: "AXLink", to: "https://example.com/page"),
                        press("Allow"), press("Emails", role: "AXCheckBox", value: "off"), press("Done", role: "AXMenuItem"), field("Title", value: "Keep me")] {
            XCTAssertEqual(MacPolicy.step(control), .ask, control.label)
        }
        for control in [press("Pay now"), press("Buy"), press("Checkout", role: "AXLink", to: "https://example.com/page"), press("Jetzt kaufen", role: "AXLink", to: "https://example.com/page"), press("Place your order")] {
            XCTAssertEqual(MacPolicy.step(control), .never, control.label)
        }
        XCTAssertEqual(MacPolicy.step(press("Payments", role: "AXLink", to: "https://example.com/page")), .run)
        for page in ["https://linear.app/issues", "http://localhost:3000/#/settings", "https://example.com/address/payments?page=2"] {
            XCTAssertTrue(MacPolicy.hasPage(URL(string: page)) && !MacPolicy.acts(URL(string: page)), page)
        }
        for other in ["https://example.com/list#", "javascript:void(0)", "mailto:a@example.com"] { XCTAssertFalse(MacPolicy.hasPage(URL(string: other)), other) }
        for doing in ["logout", "users/sign_out", "cart/add?id=3", "item?action=delete", "#/checkout"] { XCTAssertTrue(MacPolicy.acts(URL(string: "https://example.com/" + doing)), doing) }
        XCTAssertFalse(MacPolicy.hasPage(nil) || MacPolicy.acts(nil))
    }

    func testWorkingOutASumDoesNotAsk() {
        for name in ["7", "Add", "Equals", "All Clear", "Prozent"] {
            var key = press(name)
            XCTAssertEqual(MacPolicy.step(key), .ask, name)
            key.calculates = true
            XCTAssertEqual(MacPolicy.step(key), .run, name)
        }
        var note = press("Delete")
        note.calculates = true
        XCTAssertEqual(MacPolicy.step(note), .ask)
    }

    func testOnlyTheAgentsOwnTextIsReplacedWithoutAsking() {
        var body = field("Text field", value: "Packing list")
        XCTAssertEqual(MacPolicy.step(body), .ask)
        body.ownText = true
        XCTAssertEqual(MacPolicy.step(body), .run)
        XCTAssertTrue(MacField.adds("Packing list\nSocks", to: "Packing list"))
        for other in ["Packing list", "Packing", "A Packing list\nSocks"] { XCTAssertFalse(MacField.adds(other, to: "Packing list"), other) }
        XCTAssertFalse(MacField.adds("anything", to: ""))
        XCTAssertEqual(MacField.range(of: "Tea", in: "🍵 List\nTea\nMilk"), NSRange(location: 8, length: 3))
        XCTAssertNil(MacField.range(of: "Tea", in: "Tea, Tea") ?? MacField.range(of: "Jam", in: "Tea"))
        // The same to Swift, and not to the field.
        XCTAssertFalse(MacField.adds("cafe\u{301} au lait", to: "caf\u{e9}"))
        // Notes ends its text with line breaks of its own. What's added goes on the line it left ready.
        let more = MacField.addition(of: "Trip\nmilk\neggs", to: "Trip\n\n")
        XCTAssertEqual(more?.place, 5)
        XCTAssertEqual(more?.text, "milk\neggs")
        XCTAssertNil(MacField.addition(of: "Trip\nmilk", to: "Trip\n\neggs"))
        XCTAssertNil(MacField.addition(of: "Trip", to: "Trip\n"))
        XCTAssertTrue(MacField.holds("Trip\nmilk", "Trip\nmilk\n"))
        XCTAssertFalse(MacField.holds("Trip\nmilk", "Trip\n\nmilk"))
    }

    func testAnAddressIsReplacedWithoutAskingAndYourWordsAreNot() {
        XCTAssertTrue(MacPolicy.isAddressBar(identifier: "WEB_BROWSER_ADDRESS_AND_SEARCH_FIELD", label: "") && MacPolicy.isAddressBar(identifier: "", label: "Address and search bar"))
        XCTAssertFalse(MacPolicy.isAddressBar(identifier: "", label: "Bookmark address"))
        let page = URL(string: "https://www.example.com/a?b=c")
        for address in ["https://www.example.com/a?b=c", "example.com/a?b=c", "example.com", "www.example.com/"] { XCTAssertTrue(MacPolicy.isAddress(address, of: page), address) }
        for words in ["", "my half written question", "cats", "notes.txt", "v1.2", "other.com", "example.com cats", "example.com/b", "example.com/a"] { XCTAssertFalse(MacPolicy.isAddress(words, of: page), words) }
        XCTAssertFalse(MacPolicy.isAddress("example.com", of: nil))
        XCTAssertFalse(MacPolicy.isAddress("example.com/a?b=c/", of: page))
        let local = URL(string: "http://127.0.0.1:8787/page/form")
        for address in ["127.0.0.1:8787", "127.0.0.1:8787/page/form"] { XCTAssertTrue(MacPolicy.isAddress(address, of: local), address) }
        XCTAssertFalse(MacPolicy.isAddress("127.0.0.1", of: local))
        var bar = field("Address and search bar", value: "example.com")
        XCTAssertEqual(MacPolicy.step(bar), .ask)
        bar.showsAddress = true
        XCTAssertEqual(MacPolicy.step(bar), .run)
    }

    func testAThingToBuyOnAListIsNotAPayment() {
        var stamps = press("Buy stamps", role: "AXCheckBox")
        XCTAssertEqual(MacPolicy.step(stamps), .never)
        stamps.jotted = true
        XCTAssertEqual(MacPolicy.step(stamps), .ask)
        XCTAssertNil(MacStanding(stamps))
        for role in ["AXCheckBox", "AXCell", "AXButton"] { XCTAssertEqual(MacPolicy.step(press("Pay now", role: role)), .never, role) }
        for role in ["AXLink", "AXButton"] {
            var buy = press("Buy now", role: role, to: "https://example.com/page")
            buy.jotted = true
            XCTAssertEqual(MacPolicy.step(buy), .never, role)
        }
    }

    func testOnlyAChangeOfStyleNeedsItsAppInFront() {
        XCTAssertTrue(MacPolicy.restyles(press("Bold", role: "AXCheckBox")))
        XCTAssertFalse(MacPolicy.restyles(press("Checklist")) || MacPolicy.restyles(field("Bold")))
    }

    func testReturnOnlyLooksThingsUpByItself() {
        XCTAssertTrue(MacPolicy.searches(field("Find", subrole: "AXSearchField")))
        XCTAssertFalse(MacPolicy.searches(field("Search")) || MacPolicy.searches(field("Message")) || MacPolicy.searches(press("Search")))
        for text in ["eiffel tower opening date", "wikipedia", "en.wikipedia.org/wiki/Eiffel_Tower", "https://en.wikipedia.org/wiki/Special:Search?search=eiffel", "www.google.com/search?q=eiffel", "youtube.com"] {
            XCTAssertTrue(MacPolicy.looksUp(address: text), text)
        }
        for text in ["", "localhost", "example.com", "example.com/?q=secret", "http://wikipedia.org", "notwikipedia.org", "wikipedia.org.example.com", "a@wikipedia.org", "wikipedia.org:8080",
                     "google.com/url?q=https://example.com", "javascript:alert(1)", "file:///tmp/a", "en.wikipedia.org/w/index.php?action=delete"] {
            XCTAssertFalse(MacPolicy.looksUp(address: text), text)
        }
        // The front page of a site you named yourself, and nothing further in.
        for text in ["example.com", "https://www.example.com/"] { XCTAssertTrue(MacPolicy.looksUp(address: text, named: ["example.com"]), text) }
        for text in ["example.com/?q=secret", "example.com/#secret", "example.com/logout", "example.com/checkout", "https://www.example.com/forms/post", "sub.example.com", "example.com.evil.com"] { XCTAssertFalse(MacPolicy.looksUp(address: text, named: ["example.com"]), text) }
        XCTAssertEqual(MacKey.allCases.filter(\.onlyMoves), [.tab, .pageUp, .pageDown])
    }

    func testAYesForTheTaskCoversTheSameStepOnly() throws {
        var post = press("Post update")
        post.place = "linear.app"
        let allowed: Set = [try XCTUnwrap(MacStanding(post))]
        XCTAssertTrue(MacStanding.covers(post, in: allowed))
        XCTAssertFalse(MacStanding.covers(post, in: []))
        for change in [{ $0.place = "example.com" }, { $0.place = "" }, { $0.menu = "File" }] as [(inout MacControl) -> Void] {
            var other = post
            change(&other)
            XCTAssertFalse(MacStanding.covers(other, in: allowed), other.name)
        }
        XCTAssertFalse(MacStanding.covers(press("Post"), in: allowed))
        // What the agent is told matches what the card will do.
        var view = MacWindow(title: "Linear")
        XCTAssertTrue(view.add(post))
        XCTAssertEqual((view.result(.use)["controls"] as? [[String: Any]])?.first?["needsApproval"] as? Bool, true)
        XCTAssertNil((view.result(.use, allowed: allowed)["controls"] as? [[String: Any]])?.first?["needsApproval"])
    }

    func testSomeStepsAskEveryTime() {
        for control in [press("Delete issue"), press("Allow"), press("Merge pull request"), press("Löschen"), press("削除"), press("OK"), press("Continue…"), press("→"),
                        press("Open", role: "AXLink", to: "https://example.com/logout"), field("Title", value: "Keep me"),
                        press("Payment"), press("Proceed to payment"), press("Billing"), press("Invoice"), press("Review order"), press("Rechnung"),
                        press("Continuar"), press("Weiter"), press("Devam"), press("Fortsätt"), press("Usuń"), press("続行"), press("确定"), press("확인"), press("Удалить")] {
            XCTAssertEqual(MacPolicy.step(control), .ask, control.label)
            XCTAssertNil(MacStanding(control), control.label)
        }
        // Nothing to say yes to, or never yours to give.
        for control in [press("Next"), press("Pay now")] { XCTAssertNil(MacStanding(control), control.label) }
        var lost = press("Save")
        XCTAssertNotNil(MacStanding(lost))
        lost.place = MacStanding.unknownPlace
        XCTAssertNil(MacStanding(lost))
        // The address is all that rules out the link above.
        XCTAssertNotNil(MacStanding(press("Open", role: "AXLink", to: "https://example.com/list#")))
    }

    @MainActor func testAYesBelongsToASite() {
        XCTAssertEqual(MacTask.site(URL(string: "https://Linear.app/team/1?x=2")), "linear.app")
        XCTAssertEqual(MacTask.site(URL(string: "http://localhost:3000/a")), "localhost:3000")
        for other in ["file:///tmp/a.html", "about:blank", "data:text/html,hi"] { XCTAssertEqual(MacTask.site(URL(string: other)), MacStanding.unknownPlace, other) }
        XCTAssertEqual(MacTask.site(nil), MacStanding.unknownPlace)
    }

    @MainActor func testAPixelIsAPlaceOnScreen() {
        let frame = CGRect(x: 100, y: 50, width: 2000, height: 1000)
        XCTAssertEqual(MacPicture.point(x: 0, y: 0, width: 1000, height: 500, frame: frame), CGPoint(x: 101, y: 51))
        XCTAssertEqual(MacPicture.point(x: 999, y: 499, width: 1000, height: 500, frame: frame), CGPoint(x: 2099, y: 1049))
        for (x, y) in [(1000, 0), (0, 500), (-1, 0)] { XCTAssertNil(MacPicture.point(x: x, y: y, width: 1000, height: 500, frame: frame)) }
        // A field at the window's top left is at the top of a picture that counts from the bottom.
        XCTAssertEqual(MacPicture.pixels(CGRect(x: 100, y: 50, width: 200, height: 40), width: 1000, height: 500, frame: frame), CGRect(x: 0, y: 480, width: 100, height: 20))
    }

    @MainActor func testKeysTypeNothingAndCanBeAskedFor() {
        XCTAssertEqual(MacKey.allCases.map(\.rawValue), ["return", "escape", "tab", "up", "down", "left", "right", "page_up", "page_down", "home", "end", "delete"])
        XCTAssertEqual(Set(MacKey.allCases.map(\.code)).count, MacKey.allCases.count)
        // Each one asks, so its name can't read as moving around.
        for key in MacKey.allCases { XCTAssertEqual(MacPolicy.step(press("the " + key.name, role: "key")), .ask, key.name) }
    }

    func testWhatLeadsToPaying() {
        // These don't pay, but Return near one of them asks each time.
        for name in ["Payment", "Billing", "Review order", "Upgrade", "Rechnung", "Faktura", "注文"] { XCTAssertTrue(MacStanding.leadsToPaying(name), name) }
        for name in ["Post update", "Save", "Border", "Reorder"] { XCTAssertFalse(MacStanding.leadsToPaying(name), name) }
    }

    func testMenuCommandsFollowTheSameRules() {
        func command(_ label: String) -> MacControl {
            var control = press(label, role: "AXMenuItem")
            control.menu = "File"
            return control
        }
        XCTAssertEqual(command("Export…").name, "File → Export…")
        XCTAssertEqual(MacPolicy.step(command("Export…")), .ask)
        XCTAssertEqual(MacPolicy.step(command("Zoom In")), .run)
        XCTAssertNil(MacStanding(command("Delete")))
    }

    func testAShortcutIsAMenuCommand() throws {
        let undo = try MacShortcut(key: "z", with: ["command"]), redo = try MacShortcut(key: "Z", with: ["shift", "command"])
        XCTAssertTrue(undo.matches(character: "Z", code: nil, modifiers: 0))
        XCTAssertFalse(undo.matches(character: "Z", code: nil, modifiers: 1))
        XCTAssertTrue(redo.matches(character: "Z", code: nil, modifiers: 1))
        XCTAssertFalse(redo.matches(character: "", code: nil, modifiers: 1))
        XCTAssertEqual([undo.name, redo.name], ["⌘Z", "⇧⌘Z"])
        XCTAssertTrue(try MacShortcut(key: "f", with: ["control", "command"]).matches(character: "F", code: nil, modifiers: 4))
        XCTAssertTrue(try MacShortcut(key: "k", with: ["control"]).matches(character: "K", code: nil, modifiers: 12))
        XCTAssertTrue(try MacShortcut(key: "delete", with: ["command"]).matches(character: "", code: 51, modifiers: 0))
    }

    func testShortcutsThatLeaveTheAppAreRefused() {
        for key in ["q", "Q", "w", "h", "m", "tab", "space", " ", "escape", "f3", "é", "", "ab"] { XCTAssertThrowsError(try MacShortcut(key: key, with: ["command"]), key) }
        for with in [[], ["shift"], ["option"], ["shift", "option"], ["fn", "command"], ["command", "command"]] { XCTAssertThrowsError(try MacShortcut(key: "k", with: with), with.joined()) }
        XCTAssertThrowsError(try MacShortcut(key: nil, with: ["command"]))
        // Only these are ever pressed as keys, and only with Command alone.
        for key in ["b", "i", "u", "k", "return"] { XCTAssertTrue(try MacShortcut(key: key, with: ["command"]).worksInPages, key) }
        for (key, with) in [("a", ["command"]), ("v", ["command"]), ("delete", ["command"]), ("4", ["shift", "command"]), ("k", ["shift", "command"]), ("return", ["control"])] {
            XCTAssertFalse(try MacShortcut(key: key, with: with).worksInPages, key)
        }
    }

    func testAYesToOneKindOfClickIsNotAYesToAnother() throws {
        let kinds = try [MacGesture(how: nil, item: nil), MacGesture(how: "double", item: nil), MacGesture(how: "right", item: nil)]
        let asked = kinds.map { MacControl(kind: .press, role: $0.role, subrole: "", label: "Q3 plan", value: "") }
        XCTAssertEqual(Set(asked.compactMap(MacStanding.init)).count, 3)
        XCTAssertEqual(asked.compactMap { MacStanding($0)?.phrase }, ["“Q3 plan”", "double-clicking “Q3 plan”", "the right-click menu on “Q3 plan”"])
        func item(_ label: String, on name: String) -> MacControl { MacControl(kind: .press, role: "AXMenuItem", subrole: "", label: label, value: "", menu: "Right-click “\(name)”") }
        let allowed: Set = [try XCTUnwrap(MacStanding(item("Rename", on: "Q3 plan")))]
        XCTAssertTrue(MacStanding.covers(item("Rename", on: "Q3 plan"), in: allowed))
        for other in [item("Rename", on: "Q4 plan"), item("Duplicate", on: "Q3 plan"), item("Move to Trash", on: "Q3 plan")] { XCTAssertFalse(MacStanding.covers(other, in: allowed), other.name) }
        XCTAssertNil(MacStanding(item("Move to Trash", on: "Q3 plan")))
        for (how, item) in [("triple", nil), ("double", "Rename"), (nil, "Rename"), ("right", ""), ("right", " Rename"), ("right", "Re\u{200B}name")] as [(String?, String?)] {
            XCTAssertThrowsError(try MacGesture(how: how, item: item))
        }
    }

    func testTypingAtASpotIsPlainText() throws {
        XCTAssertEqual(try MacGesture.typing("Hi 👋🏽\nthere"), .type("Hi 👋🏽\nthere"))
        for text in [nil, "", "a\tb", "a\u{1B}b", "a\u{7F}", "a\r", "a\u{F700}", "a\u{202E}b", String(repeating: "a", count: 2001)] { XCTAssertThrowsError(try MacGesture.typing(text)) }
        let family = "👨‍👩‍👧‍👦", line = String(repeating: "ab" + family, count: 5)
        XCTAssertEqual(MacGesture.chunks(line).joined(), line)
        XCTAssertTrue(MacGesture.chunks(line).allSatisfy { $0.utf16.count <= 20 })
        XCTAssertEqual(MacGesture.chunks(""), [])
        XCTAssertEqual(MacGesture.chunks("hé👍🏽", joined: false), ["h", "é", "👍🏽"])
        let stacked = "a" + String(repeating: "\u{301}", count: 50) + "b"
        XCTAssertEqual(MacGesture.chunks(stacked).flatMap { Array($0.utf16) }, Array(stacked.utf16))
        XCTAssertTrue(MacGesture.chunks(stacked).allSatisfy { $0.utf16.count <= 20 })
    }

    func testReadingFurther() throws {
        XCTAssertEqual(try MacRange(part: nil, find: nil, menus: nil), .first)
        for part in [0, 6] { XCTAssertThrowsError(try MacRange(part: part, find: nil, menus: nil)) }
        XCTAssertThrowsError(try MacRange(part: nil, find: " \u{200b} ", menus: nil))
        XCTAssertEqual(MacRange.first.scrolled(down: true, more: true).part, 2)
        XCTAssertEqual(MacRange.first.scrolled(down: true, more: false), .first)
        XCTAssertEqual(MacRange.first.scrolled(down: false, more: true), .first)
        XCTAssertEqual(try MacRange(part: 3, find: "tea", menus: nil).scrolled(down: false, more: true), try MacRange(part: 2, find: "tea", menus: nil))
        XCTAssertEqual(try MacRange(part: 5, find: nil, menus: nil).scrolled(down: true, more: true).part, 5)
        XCTAssertEqual(try MacRange(part: nil, find: nil, menus: true).scrolled(down: true, more: true), .first)
        XCTAssertEqual(try XCTUnwrap(MacRange.scrollBar(from: 0, down: true, visible: 100, content: 1000)), 0.1, accuracy: 0.0001)
        XCTAssertEqual(MacRange.scrollBar(from: 0.95, down: true, visible: 100, content: 1000), 1)
        XCTAssertEqual(MacRange.scrollBar(from: 0.05, down: false, visible: 100, content: 1000), 0)
        XCTAssertNil(MacRange.scrollBar(from: 0, down: true, visible: 100, content: 80))
        let range = try MacRange(part: nil, find: "cafe", menus: nil)
        XCTAssertTrue(range.wants("Order", "Le Café"))
        XCTAssertFalse(range.wants("Order", ""))
        XCTAssertTrue(MacRange.first.wants("anything"))
        XCTAssertNil(MacWindow(title: "A").result(.use)["part"])
        XCTAssertEqual(MacWindow(title: "A", part: 2).result(.use)["part"] as? Int, 2)
    }

    @MainActor func testOnlyAQuietAgentCanLoseItsApp() {
        XCTAssertTrue(MacTask.isQuiet(.ready, for: 61))
        XCTAssertFalse(MacTask.isQuiet(.ready, for: 59))
        for busy in [MacTask.State.proposed, .opening, .working, .review("Send", every: nil)] { XCTAssertFalse(MacTask.isQuiet(busy, for: 600)) }
    }

    func testSecretsAndHiddenText() {
        for label in ["Password", "API key", "Enter your one-time code", "CVV", "PIN"] { XCTAssertTrue(MacPolicy.isSecret(label), label) }
        for label in ["Spinning", "Title", "Shipping"] { XCTAssertFalse(MacPolicy.isSecret(label), label) }
        XCTAssertEqual(MacPolicy.plain("Save\u{202e}\n  now\u{200b}!", limit: 100), "Save now !")
        XCTAssertEqual(MacPolicy.plain("abcdef", limit: 3), "abc")
    }

    func testAViewIsGoodForWhatItShowed() throws {
        var view = MacWindow(title: "Inbox")
        view.add(text: "Hello")
        view.add(text: "Hello")
        XCTAssertTrue(view.add(press("Send")))
        XCTAssertTrue(view.add(field("Subject")))
        XCTAssertTrue(view.add(press("Pay")))
        XCTAssertEqual(try view.control(revision: view.revision, index: 0, value: nil), press("Send"))
        XCTAssertEqual(try view.control(revision: view.revision, index: 1, value: "Two\nlines"), field("Subject"))
        XCTAssertThrowsError(try view.control(revision: UUID(), index: 0, value: nil))
        XCTAssertThrowsError(try view.control(revision: view.revision, index: 3, value: nil))
        XCTAssertThrowsError(try view.control(revision: view.revision, index: 0, value: "text"))
        XCTAssertThrowsError(try view.control(revision: view.revision, index: 1, value: nil))
        XCTAssertThrowsError(try view.control(revision: view.revision, index: 1, value: "a\u{202e}b"))

        let used = view.result(.use)
        XCTAssertEqual(used["text"] as? String, "Hello")
        let rows = try XCTUnwrap(used["controls"] as? [[String: Any]])
        XCTAssertEqual(rows[0]["needsApproval"] as? Bool, true)
        XCTAssertNil(rows[1]["needsApproval"])
        XCTAssertEqual(rows[2]["personOnly"] as? Bool, true)
        XCTAssertNil(view.result(.look)["controls"])
        // It can point at things in an app it may only look at.
        XCTAssertEqual((view.result(.look)["targets"] as? [[String: Any]])?.compactMap { $0["label"] as? String }, ["Send", "Subject", "Pay"])

        XCTAssertFalse(view.add(field("Token", value: "hunter2", subrole: "AXSecureTextField")))
        XCTAssertFalse(view.add(field("API key", value: "hunter2")))
        XCTAssertTrue(view.add(press("Forgot password?", role: "AXLink", to: "https://example.com/page")))
        XCTAssertFalse(String(describing: view.result(.use)).contains("hunter2"))
    }

    func testAViewStaysSmall() {
        var view = MacWindow(title: "Long")
        for n in 0..<MacWindow.maxControls { XCTAssertTrue(view.add(press("Row \(n)"))) }
        XCTAssertFalse(view.cut)
        XCTAssertFalse(view.add(press("One more")))
        XCTAssertTrue(view.cut)
        var text = MacWindow(title: "Text")
        for n in 0..<200 { text.add(text: "\(n) " + String(repeating: "x", count: 495)) }
        XCTAssertTrue(text.cut)
        XCTAssertLessThanOrEqual(text.text.joined().utf8.count, MacWindow.maxBytes)
    }

    @MainActor func testARequestNamesAnAppAndAGoal() throws {
        XCTAssertThrowsError(try MacTask(app: "Terminal", goal: "Run a command", id: UUID()))
        XCTAssertThrowsError(try MacTask(app: "No Such App Here", goal: "Look", id: UUID()))
        XCTAssertThrowsError(try MacTask(app: "Calculator", goal: " \n", id: UUID()))
        let task = try MacTask(app: "calculator", goal: "Add\u{202e} two\nnumbers", id: UUID())
        XCTAssertEqual(task.name, "Calculator")
        XCTAssertEqual(task.agent, "A local agent")
        XCTAssertNil(task.folder)
        XCTAssertEqual(try MacTask(app: "calculator", goal: "Add", id: UUID(), agent: "Codex", folder: "site\n").folder, "site")
        XCTAssertEqual(try MacTask(app: "calculator", goal: "Add", id: UUID(), agent: "Codex in\u{202e} site").agent, "Codex in site")
        XCTAssertEqual(task.goal, "Add two numbers")
        XCTAssertEqual(task.status, "awaiting_user")
        XCTAssertTrue(task.needsYou)
        // Nothing the agent sends moves it on before you choose.
        let act = BridgeRequest(request: UUID(), operation: "mac_act", steps: nil, job: task.id, assistant: nil, revision: UUID(), index: 0)
        XCTAssertThrowsError(try task.act(act))
        XCTAssertThrowsError(try task.refresh())
        XCTAssertThrowsError(try task.scroll(act))
        XCTAssertThrowsError(try task.takePicture())
        XCTAssertThrowsError(try task.click(act))
        XCTAssertThrowsError(try task.press(act))
        XCTAssertThrowsError(try task.point(act))
        XCTAssertThrowsError(try task.copySecret(act))
        XCTAssertThrowsError(try task.pasteSecret(act))
        XCTAssertEqual(task.state, .proposed)
        var how: String?
        task.onEnd = { how = $0 }
        task.end("declined")
        task.end("again")
        XCTAssertEqual(how, "declined")
    }

    @MainActor func testACloudAgentIsNamedAndNeverGetsAYesForTheWholeTask() throws {
        let line = #"{"request":"\#(UUID().uuidString)","operation":"mac_propose","app":"Calculator","goal":"Add","agent":"Claude","cloud":true}"#
        let request = try JSONDecoder().decode(BridgeRequest.self, from: Data(line.utf8))
        XCTAssertEqual(request.cloud, true)
        let cloud = try MacTask(app: "calculator", goal: "Add", id: UUID(), agent: "Claude", cloud: true)
        XCTAssertEqual(cloud.agent, "Claude")
        XCTAssertNil(cloud.offered("“Save”"))
        XCTAssertEqual(try MacTask(app: "calculator", goal: "Add", id: UUID(), agent: " ", cloud: true).agent, "A cloud agent")
        let local = try MacTask(app: "calculator", goal: "Add", id: UUID(), agent: "Codex")
        XCTAssertFalse(local.cloud)
        XCTAssertEqual(local.offered("“Save”"), "“Save”")
    }

    func testAStepIsOverOnceItShowsAndHoldsStill() {
        func window(_ lines: String...) -> MacWindow {
            var window = MacWindow(title: "A")
            lines.forEach { window.add(text: $0) }
            return window
        }
        // One reading every 100 ms.
        func readings(_ windows: [MacWindow], before: MacWindow?) -> Int? {
            var settling = MacSettling(before: before, limit: .milliseconds(700))
            return windows.indices.first { settling.isOver(windows[$0], after: .milliseconds(100 * ($0 + 1))) }
        }
        let old = window("one"), half = window("one", "tw"), new = window("one", "two")
        XCTAssertEqual(readings(Array(repeating: new, count: 9), before: old), 4)
        XCTAssertEqual(readings([old] + Array(repeating: new, count: 9), before: old), 5)
        // The rest comes 300 ms after the first piece.
        XCTAssertEqual(readings([half, half, half] + Array(repeating: new, count: 9), before: old), 6)
        // Nothing shows, or nothing tells what was there before: the whole time.
        XCTAssertEqual(readings(Array(repeating: old, count: 9), before: old), 6)
        XCTAssertEqual(readings(Array(repeating: new, count: 9), before: nil), 6)
    }

    @MainActor func testItsCardKeepsClearOfTheOthers() {
        let area = NSRect(x: 0, y: 0, width: 1400, height: 800), size = NSSize(width: 500, height: 200)
        XCTAssertEqual(MacPrompt.origin(for: size, in: area, around: []), NSPoint(x: 450, y: 594))
        // Under a card that's already there, and not moved by one elsewhere.
        let card = NSRect(x: 400, y: 490, width: 600, height: 300)
        XCTAssertEqual(MacPrompt.origin(for: size, in: area, around: [card, NSRect(x: 0, y: 0, width: 200, height: 40)]), NSPoint(x: 450, y: 284))
        // Beside one that leaves no room below, and still on the screen.
        XCTAssertEqual(MacPrompt.origin(for: size, in: area, around: [NSRect(x: 400, y: 100, width: 450, height: 690)]), NSPoint(x: 856, y: 594))
        XCTAssertEqual(MacPrompt.origin(for: size, in: area, around: [NSRect(x: 400, y: 100, width: 600, height: 690)]).x, 900)
    }
}
