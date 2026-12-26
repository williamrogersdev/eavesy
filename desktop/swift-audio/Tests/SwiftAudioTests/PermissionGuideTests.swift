import XCTest
@testable import SwiftAudio

final class PermissionGuideTests: XCTestCase {
    private let card = CGSize(width: 340, height: 160)
    private let visible = CGRect(x: 0, y: 0, width: 1512, height: 944)

    private func accessibility(_ major: Int, _ minor: Int, limited: Bool = false) -> PermissionGuide.Pane? {
        PermissionGuide.pane("accessibility", limited: limited,
                             macOS: OperatingSystemVersion(majorVersion: major, minorVersion: minor, patchVersion: 0))
    }

    func testNamesTheListAsThisMacOSDoes() {
        XCTAssertEqual(accessibility(26, 4)?.name, "Accessibility")
        XCTAssertEqual(accessibility(27, 2)?.name, "Device Control and Data Access")
        XCTAssertEqual(accessibility(27, 3)?.name, "System & App Protection Override")
        XCTAssertEqual(accessibility(28, 0)?.name, "System & App Protection Override")
    }

    func testListsTheClicksOnlyWhereTheListTakesNoDrag() {
        XCTAssertEqual(accessibility(26, 4)?.steps, [])
        XCTAssertEqual(accessibility(27, 2)?.steps, [])
        XCTAssertEqual(accessibility(27, 3)?.steps.count, 4)
        // In the list for chosen apps only: it has to come off first.
        let limited = accessibility(27, 3, limited: true)?.steps
        XCTAssertEqual(limited?.count, 5)
        XCTAssertEqual(limited?.first?.contains("remove"), true)
    }

    func testKnowsThePanesItHelpsWith() {
        XCTAssertNotNil(PermissionGuide.pane("accessibility"))
        XCTAssertNotNil(PermissionGuide.pane("screen"))
        XCTAssertNotNil(PermissionGuide.pane("input_monitoring"))
        XCTAssertNil(PermissionGuide.pane("microphone"))
    }

    func testSitsUnderSettingsRightEdgeWhenThereIsRoom() {
        let settings = CGRect(x: 300, y: 400, width: 700, height: 500)
        let origin = PermissionGuide.origin(card: card, settings: settings, visible: visible)
        XCTAssertEqual(origin.x, settings.maxX - card.width)
        XCTAssertEqual(origin.y, settings.minY - 12 - card.height)
    }

    func testGoesBesideSettingsWhenItReachesTheBottom() {
        let settings = CGRect(x: 100, y: 40, width: 700, height: 860)
        let origin = PermissionGuide.origin(card: card, settings: settings, visible: visible)
        XCTAssertEqual(origin, CGPoint(x: settings.maxX + 12, y: settings.minY))
    }

    func testFallsInsideTheCornerWhenSettingsFillsTheScreen() {
        let settings = visible
        let origin = PermissionGuide.origin(card: card, settings: settings, visible: visible)
        XCTAssertEqual(origin, CGPoint(x: visible.maxX - card.width - 12, y: visible.minY + 12))
    }

    func testTakesTheFarCornerWhenThereIsNoRoomBesideSettings() {
        let settings = CGRect(x: 0, y: 0, width: 250, height: 944)
        let narrowVisible = CGRect(x: 0, y: 0, width: 600, height: 944)
        let origin = PermissionGuide.origin(card: card, settings: settings, visible: narrowVisible)
        XCTAssertEqual(origin, CGPoint(x: 600 - card.width - 12, y: 12))
    }

    func testGoesToTheLeftWhenSettingsIsAtTheRightEdge() {
        let settings = CGRect(x: 800, y: 40, width: 700, height: 860)
        let origin = PermissionGuide.origin(card: card, settings: settings, visible: visible)
        XCTAssertEqual(origin, CGPoint(x: settings.minX - 12 - card.width, y: settings.minY))
    }

    func testStaysOnScreenBesideAWindowNearTheTop() {
        let short = CGRect(x: 0, y: 0, width: 1024, height: 400)
        let settings = CGRect(x: 0, y: 200, width: 500, height: 200)
        let origin = PermissionGuide.origin(card: CGSize(width: 340, height: 260), settings: settings, visible: short)
        XCTAssertEqual(origin, CGPoint(x: 512, y: 128))
    }

    func testKeepsClearOfASheetsButtonsOnASmallScreen() {
        let small = CGRect(x: 0, y: 0, width: 1024, height: 743)
        let sheet = CGRect(x: 287, y: 30, width: 450, height: 420)
        let steps = CGSize(width: 340, height: 260)
        let card = CGRect(origin: PermissionGuide.origin(card: steps, settings: sheet, visible: small), size: steps)
        XCTAssertTrue(card.intersection(sheet).isEmpty)
        XCTAssertTrue(small.contains(card))
    }

    func testConvertsCoreGraphicsBoundsToCocoa() {
        let rect = PermissionGuide.cocoaRect(fromCG: CGRect(x: 10, y: 20, width: 100, height: 50), mainScreenHeight: 1000)
        XCTAssertEqual(rect, CGRect(x: 10, y: 930, width: 100, height: 50))
    }
}
