import XCTest

/// Drives the real app on a simulator against `DemoAccount`: launch, the
/// library from the account, a recording's page, asking, the to-do list,
/// saving a note and seeing it reach the account, settings. It stands in for
/// trying a build on a phone before it ships, and the release refuses to go
/// out when it fails. What a simulator cannot show is in docs/RELEASING.md.
///
/// The same run takes the App Store screenshots: set `SCREENSHOTS_DIR` (as
/// `TEST_RUNNER_SCREENSHOTS_DIR` to xcodebuild) and they are written there.
final class SmokeTests: XCTestCase {
    private static let port: UInt16 = 48_713
    private var server: StubServer!
    private var account: DemoAccount!
    private var app: XCUIApplication!

    override func setUpWithError() throws {
        continueAfterFailure = false
        let account = DemoAccount()
        self.account = account
        server = try StubServer(port: Self.port) { account.answer($0) }
        app = XCUIApplication()
        // A debug build takes its server and its device token from the command line (`Uploads`).
        app.launchArguments = ["-apiBase", "http://localhost:\(Self.port)", "-deviceToken", DemoAccount.token]
    }

    override func tearDown() {
        // On a failure, what the app asked the account for says how far it got.
        if (testRun?.failureCount ?? 0) > 0 {
            add(XCTAttachment(screenshot: XCUIScreen.main.screenshot()))
            print("requests the app made:\n" + account.requests.joined(separator: "\n"))
            print(app.debugDescription)
        }
        server?.stop()
    }

    @MainActor
    func testTheAppEndToEnd() throws {
        app.launch()

        // The account's library arrives through the change feed.
        let meeting = app.staticTexts["Weekly planning"]
        XCTAssertTrue(meeting.waitForExistence(timeout: 30), "the library never showed the account's items")
        XCTAssertTrue(app.staticTexts["Questions for the landlord"].exists)
        XCTAssertTrue(app.staticTexts["Design review"].waitForExistence(timeout: 10), "the meeting about to start isn't offered")
        shot("01-library")

        // A recording's page: summary and transcript.
        meeting.tap()
        XCTAssertTrue(text(containing: "The launch moves from the 7th to the 14th").waitForExistence(timeout: 15), "no summary on the recording's page")
        shot("02-meeting")
        app.swipeUp()
        XCTAssertTrue(text(containing: "Are we still on for the 7th").waitForExistence(timeout: 10), "no transcript on the recording's page")
        app.navigationBars.buttons.firstMatch.tap()

        // Asking.
        app.buttons["Ask Eavesy"].tap()
        let question = app.textFields["Ask a question"]
        XCTAssertTrue(question.waitForExistence(timeout: 10))
        question.tap()
        skipKeyboardIntro()
        question.typeText("What did we decide about the launch?")
        app.buttons["Send"].tap()
        XCTAssertTrue(text(containing: "move the launch to the 14th").waitForExistence(timeout: 15), "no answer came back")
        shot("03-ask")
        app.buttons["Done"].tap()

        // What the meetings left open.
        let todo = app.staticTexts["3 things to do from your meetings"]
        if todo.waitForExistence(timeout: 5) {
            todo.tap()
            XCTAssertTrue(app.staticTexts["Send the revised launch plan"].waitForExistence(timeout: 10), "the to-do list is empty")
            shot("04-todo")
            app.navigationBars.buttons.firstMatch.tap()
        } else {
            XCTFail("the library has no to-do row")
        }

        // A note is written to the phone, sent, and comes back as the account's.
        app.buttons["Note"].tap()
        let editor = app.textViews.firstMatch
        XCTAssertTrue(editor.waitForExistence(timeout: 10))
        skipKeyboardIntro()
        editor.typeText("Gift ideas for Maya\nA good chef's knife, or the ceramics class she mentioned.")
        shot("05-note")
        app.buttons["Save"].tap()
        XCTAssertTrue(app.staticTexts["Gift ideas for Maya"].waitForExistence(timeout: 10), "the saved note isn't in the list")
        // The account kept it under its title, and the feed gave it back as the account's.
        let account = account!
        let kept = expectation(for: NSPredicate { _, _ in account.keptTitles == ["Gift ideas for Maya"] && account.keptServed > 0 }, evaluatedWith: nil)
        wait(for: [kept], timeout: 45)
        XCTAssertTrue(app.staticTexts["Gift ideas for Maya"].exists, "the note left the list once the account had it")

        // Settings: who is signed in, and the way out and the way to delete the account.
        app.buttons["Account and settings"].tap()
        XCTAssertTrue(app.staticTexts["Sam Rivera"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.buttons["Sign out"].exists)
        XCTAssertTrue(app.links["Delete account"].exists || app.buttons["Delete account"].exists, "no way to delete the account")
        XCTAssertTrue(app.links["Privacy"].exists || app.buttons["Privacy"].exists)
    }

    /// A new simulator explains slide-to-type over the keyboard the first time it shows.
    @MainActor
    private func skipKeyboardIntro() {
        let intro = app.buttons["Continue"]
        if intro.waitForExistence(timeout: 2) { intro.tap() }
    }

    private func text(containing words: String) -> XCUIElement {
        app.staticTexts.containing(NSPredicate(format: "label CONTAINS[c] %@", words)).firstMatch
    }

    /// Kept with the test result, and written out for the store when asked.
    @MainActor
    private func shot(_ name: String) {
        let screenshot = XCUIScreen.main.screenshot()
        let attachment = XCTAttachment(screenshot: screenshot)
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
        guard let folder = ProcessInfo.processInfo.environment["SCREENSHOTS_DIR"], !folder.isEmpty else { return }
        let url = URL(fileURLWithPath: folder, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        try? screenshot.pngRepresentation.write(to: url.appendingPathComponent("\(name).png"))
    }
}
