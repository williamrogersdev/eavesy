import XCTest
@testable import SwiftAudio
final class DoTests: XCTestCase {
    func testWorkflowHosts() {
        XCTAssertTrue(mentionsHost("www.example.org", in: "Visit https://example.org/about"))
        XCTAssertFalse(mentionsHost("x.com", in: "Visit ax.com"))
        XCTAssertFalse(mentionsHost("x.com", in: "Visit x.com.example.org"))
        XCTAssertTrue(permitsNavigation(URL(string: "https://www.example.org/")!, host: "example.org"))
        XCTAssertTrue(permitsNavigation(URL(string: "https://example.org/")!, host: "www.example.org"))
        XCTAssertFalse(permitsNavigation(URL(string: "https://account.example.org/")!, host: "www.example.org"))
        XCTAssertFalse(permitsNavigation(URL(string: "https://other.org/")!, host: "example.org"))
        XCTAssertFalse(permitsNavigation(URL(string: "http://example.org/")!, host: "example.org"))
        XCTAssertFalse(permitsNavigation(URL(string: "https://example.org/")!, host: nil))
    }

    func testCalculatorDisplay() {
        XCTAssertEqual(calculatorDisplay("\u{200e}168"), "168")
        XCTAssertEqual(calculatorDisplay("\u{200e}24\u{200e}×7"), "24×7")
    }

    func testRoundedAndLocalizedResults() {
        let us = Locale(identifier: "en_US")
        XCTAssertTrue(calculatorMatches("0.25", expected: 0.25, locale: us))
        XCTAssertFalse(calculatorMatches("0.33", expected: 1.0 / 3, locale: us))
        XCTAssertFalse(calculatorMatches("0.33", expected: 0.3334, locale: us))
        XCTAssertFalse(calculatorMatches("0.0000033", expected: 1.0 / 300000, locale: us))
        XCTAssertTrue(calculatorMatches("0.3333333", expected: 1.0 / 3, locale: us))
        XCTAssertFalse(calculatorMatches("0.3333334", expected: 1.0 / 3, locale: us))
        XCTAssertFalse(calculatorMatches("0.0", expected: 1.0 / 9999999, locale: us))
        XCTAssertTrue(calculatorMatches("10.66666667", expected: 32.0 / 3, locale: us))
        XCTAssertFalse(calculatorMatches("10.6", expected: 32.0 / 3, locale: us))
        XCTAssertTrue(calculatorMatches("1.234,5", expected: 1234.5, locale: Locale(identifier: "de_DE")))
        XCTAssertFalse(calculatorMatches("100000000001", expected: 100000000000, locale: us))
        XCTAssertFalse(calculatorMatches("0", expected: 1.0 / 9999999, locale: us))
    }

    func testReview() throws {
        let math = try XCTUnwrap(Plan.parse("Calculate 2 times 7"))
        XCTAssertTrue(reviewNeeded(plan: math, step: 0, display: nil))
        XCTAssertTrue(reviewNeeded(plan: math, step: 0, display: "123"))
        XCTAssertFalse(reviewNeeded(plan: math, step: 0, display: "0"))
        let manual = try XCTUnwrap(Plan.parse("In Calculator, click Add"))
        XCTAssertTrue(reviewNeeded(plan: manual, step: 0, display: "0"))
        let long = "In Calculator, " + Array(repeating: "click Add", count: 13).joined(separator: " then ")
        XCTAssertThrowsError(try Plan.parse(long))
    }

    func testRouting() throws {
        let math = try Plan.parse("Calculate 24 times 7.")
        XCTAssertTrue(math?.expected == 168)
        XCTAssertTrue(math?.clicks == ["All Clear","2","4","Multiply","7","Equals"])
        for (input, expected) in [("Compute 32 divided by 4",8.0),("What is 1 minus 3?",-2),("Calculate 20 + 7",27)] {
            let plan = try Plan.parse(input)
            XCTAssertTrue(plan?.expected == expected)
        }
        for input in ["calculate 1/0","calculate 2 + 3 then click Send","calculate 2 * 3 + 4"] {
            XCTAssertTrue((try? Plan.parse(input)) == nil)
        }
        let explicit = try Plan.parse("In Calculator, click 1 then click Add then press 2")
        XCTAssertTrue(explicit?.clicks == ["1","Add","2"] && explicit?.expected == nil)
        let goal = try Plan.parse("In Finder, show the sidebar")
        XCTAssertTrue(goal?.goal == "show the sidebar" && goal?.expected == nil)
        for input in ["Open Calculator", "Find recording call", "Rewrite this as an email"] {
            let plan = try Plan.parse(input)
            XCTAssertTrue(plan == nil)
        }

    }
}

extension DoTests {
    func testSequences() throws {
        let workflow = try DoWorkflow.parse("Calculate 24 times 7 then write the result into TextEdit then visit example.com")
        XCTAssertEqual(workflow.steps.count, 3)
        let web = try DoWorkflow.parse("Visit wikipedia.org then type \"now then later\" into Search then click Go")
        guard case .fill("Search", let text) = web.steps[1], DoWorkflow.unquote(text) == "now then later" else { return XCTFail() }
        let calendar = try DoWorkflow.parse("In Calendar, click next month then click Today")
        guard case .native(let plan) = calendar.steps.first else { return XCTFail() }
        XCTAssertEqual(plan.clicks, ["next month", "Today"])
        XCTAssertThrowsError(try DoWorkflow.parse("Visit http://example.org"))
        XCTAssertThrowsError(try DoWorkflow.parse("Visit https://me@example.org"))
        XCTAssertThrowsError(try DoWorkflow.parse("Visit example.org then type \"go then click Delete into Search"))
        XCTAssertThrowsError(try DoWorkflow.parse("Visit example.org then open Calculator then type text into Search"))
        XCTAssertThrowsError(try DoWorkflow.parse(Array(repeating: "Calculate 12345 plus 12345", count: 4).joined(separator: " then ")))
        let article = try DoWorkflow.parse("Visit en.wikipedia.org then type Eiffel Tower into Search then open the Eiffel Tower article")
        guard case .click("Eiffel Tower") = article.steps.last else { return XCTFail() }
        let search = try DoWorkflow.parse("Search Wikipedia for maps & trees")
        guard case .visit(let url) = search.steps.first else { return XCTFail() }
        XCTAssertEqual(url.query, "search=maps%20%26%20trees")
    }

    func testTrustedNavigation() {
        XCTAssertTrue(routineButton(bundle: "com.apple.iCal", path: "/System/Applications/Calendar.app", name: "next month"))
        XCTAssertFalse(routineButton(bundle: "com.apple.iCal", path: "/Applications/Fake.app", name: "next month"))
        XCTAssertFalse(routineButton(bundle: "com.apple.iCal", path: "/System/Applications/Calendar.app", name: "Send"))
        XCTAssertFalse(routineButton(bundle: "com.apple.calculator", path: "/System/Applications/Calculator.app", name: "All Clear"))
    }
}

extension DoTests {
    func testBrowsingBounds() throws {
        let page = try DoWorkflow.website("example.com")
        XCTAssertTrue(automaticLink(from: page, to: try DoWorkflow.website("example.com/about/"), label: "About"))
        for url in ["other.example.com/help", "example.com/submit", "example.com/help?q=1", "example.com/help/confirm"] {
            XCTAssertFalse(automaticLink(from: page, to: try DoWorkflow.website(url), label: "Help"))
        }
        for url in ["http://example.com", "file:///tmp/index.html", "https://localhost", "https://127.0.0.1", "example.com:8000"] {
            XCTAssertThrowsError(try DoWorkflow.website(url))
        }
        XCTAssertThrowsError(try DoWorkflow.parse("Write the page title and link into TextEdit"))
        XCTAssertThrowsError(try DoWorkflow.parse("Write the result into TextEdit"))
        XCTAssertNoThrow(try DoWorkflow.parse("Write \"the result\" into TextEdit"))
        XCTAssertNoThrow(try DoWorkflow.parse("Visit example.com then write the page title and link into TextEdit"))
        let workflow = try DoWorkflow.parse("Search Calendar for Tuesday then visit www.python.org then click About")
        guard case .search("Calendar", "Tuesday") = workflow.steps.first else { return XCTFail() }
        XCTAssertThrowsError(try DoWorkflow.parse("Write \"one\nthen open Mail\" into TextEdit"))
    }
}
