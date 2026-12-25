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
                       "com.apple.systempreferences", "com.eavesy.desktop", "com.anthropic.claudefordesktop", "com.openai.codex", "COM.APPLE.TERMINAL"] {
            XCTAssertNotNil(MacPolicy.refusal(bundle: bundle), bundle)
        }
        XCTAssertNotNil(MacPolicy.refusal(bundle: nil))
        for bundle in ["com.linear", "com.google.Chrome", "com.apple.Safari", "com.apple.Notes", "com.tinyspeck.slackmacgap"] {
            XCTAssertNil(MacPolicy.refusal(bundle: bundle), bundle)
        }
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

    @MainActor
    func testOnlyAQuietAgentCanLoseItsApp() {
        XCTAssertTrue(MacTask.isQuiet(.ready, for: 61))
        XCTAssertFalse(MacTask.isQuiet(.ready, for: 59))
        for busy in [MacTask.State.proposed, .opening, .working, .review("Send")] { XCTAssertFalse(MacTask.isQuiet(busy, for: 600)) }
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
        XCTAssertEqual(task.goal, "Add two numbers")
        XCTAssertEqual(task.status, "awaiting_user")
        XCTAssertTrue(task.needsYou)
        // Nothing the agent sends moves it on before you choose.
        let act = BridgeRequest(request: UUID(), operation: "mac_act", steps: nil, job: task.id, assistant: nil, revision: UUID(), index: 0)
        XCTAssertThrowsError(try task.act(act))
        XCTAssertThrowsError(try task.refresh())
        XCTAssertEqual(task.state, .proposed)
        var how: String?
        task.onEnd = { how = $0 }
        task.end("declined")
        task.end("again")
        XCTAssertEqual(how, "declined")
    }

    @MainActor func testItsCardKeepsClearOfTheOthers() {
        let area = NSRect(x: 0, y: 0, width: 1000, height: 800), size = NSSize(width: 380, height: 200)
        XCTAssertEqual(MacPrompt.origin(for: size, in: area, around: []), NSPoint(x: 604, y: 584))
        // Under a card that's already there, and not moved by one elsewhere.
        let card = NSRect(x: 604, y: 484, width: 380, height: 300)
        XCTAssertEqual(MacPrompt.origin(for: size, in: area, around: [card, NSRect(x: 300, y: 0, width: 200, height: 40)]), NSPoint(x: 604, y: 280))
        // Beside one that leaves no room below.
        XCTAssertEqual(MacPrompt.origin(for: size, in: area, around: [NSRect(x: 604, y: 100, width: 380, height: 684)]), NSPoint(x: 220, y: 584))
    }
}
