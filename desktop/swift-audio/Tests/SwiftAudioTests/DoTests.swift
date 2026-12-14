import XCTest
@testable import SwiftAudio
final class DoTests: XCTestCase {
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
