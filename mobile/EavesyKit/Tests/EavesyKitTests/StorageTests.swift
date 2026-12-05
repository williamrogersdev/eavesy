import CoreGraphics
import ImageIO
import UniformTypeIdentifiers
import XCTest
@testable import EavesyKit

final class StorageTests: XCTestCase {
    private var root: URL!

    override func setUpWithError() throws {
        root = FileManager.default.temporaryDirectory.appendingPathComponent("eavesy-\(UUID().uuidString)")
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: root)
    }

    // MARK: Outbox loading

    func testAStoreOpenedWithoutLoadingReadsTheDiskWhenAsked() throws {
        let first = try OutboxStore(root: root)
        let note = try first.addNote("kept")

        let lazy = try OutboxStore(root: root, loadNow: false)
        XCTAssertTrue(lazy.items.isEmpty)
        lazy.load()
        XCTAssertEqual(lazy.item(note.id)?.text, "kept")
    }

    func testLoadingLeavesARecordingThatHasJustStartedAlone() throws {
        let lazy = try OutboxStore(root: root, loadNow: false)
        let live = OutboxItem(kind: .recording, title: "Voice note", state: .recording)
        try lazy.save(live)

        // The file on disk says "recording", as an interrupted one would. This one is live.
        lazy.load()
        XCTAssertEqual(lazy.item(live.id)?.state, .recording)
    }

    func testLoadingTellsObservers() throws {
        _ = try OutboxStore(root: root).addNote("kept")
        let lazy = try OutboxStore(root: root, loadNow: false)
        let told = expectation(description: "observer")
        lazy.observe { told.fulfill() }
        lazy.load()
        wait(for: [told], timeout: 1)
    }

    // MARK: Pictures

    private func image(_ width: Int, _ height: Int, as type: UTType) throws -> Data {
        let context = try XCTUnwrap(CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        context.setFillColor(CGColor(red: 0.9, green: 0.6, blue: 0.1, alpha: 1))
        context.fill(CGRect(x: 0, y: 0, width: width, height: height))
        let out = NSMutableData()
        // Not every machine can write every format (HEIC needs an encoder).
        guard let destination = CGImageDestinationCreateWithData(out, type.identifier as CFString, 1, nil) else {
            throw XCTSkip("this machine can't write \(type.identifier)")
        }
        CGImageDestinationAddImage(destination, try XCTUnwrap(context.makeImage()), nil)
        guard CGImageDestinationFinalize(destination) else { throw XCTSkip("this machine can't write \(type.identifier)") }
        return out as Data
    }

    private func size(_ data: Data) throws -> (type: UTType, width: Int, height: Int) {
        let source = try XCTUnwrap(CGImageSourceCreateWithData(data as CFData, nil))
        let properties = try XCTUnwrap(CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any])
        let type = try XCTUnwrap(CGImageSourceGetType(source).flatMap { UTType($0 as String) })
        return (type, try XCTUnwrap(properties[kCGImagePropertyPixelWidth] as? Int), try XCTUnwrap(properties[kCGImagePropertyPixelHeight] as? Int))
    }

    func testABigCameraPictureIsMadeSmaller() throws {
        let original = try image(4_000, 3_000, as: .jpeg)
        let kept = try XCTUnwrap(ImageEncoder.photo(from: original))
        let result = try size(kept)
        XCTAssertEqual(result.type, .jpeg)
        XCTAssertEqual(result.width, 3_072)
        XCTAssertEqual(result.height, 2_304)
    }

    func testASmallJPEGIsKeptAsItIs() throws {
        let original = try image(800, 600, as: .jpeg)
        XCTAssertEqual(ImageEncoder.photo(from: original), original)
    }

    func testASmallHEICPictureBecomesAJPEGOfTheSameSize() throws {
        let original = try image(800, 600, as: .heic)
        let kept = try XCTUnwrap(ImageEncoder.photo(from: original))
        let result = try size(kept)
        XCTAssertEqual(result.type, .jpeg)
        XCTAssertEqual(result.width, 800)
        XCTAssertEqual(result.height, 600)
    }

    func testABigHEICPictureBecomesASmallerJPEG() throws {
        let original = try image(4_000, 3_000, as: .heic)
        let result = try size(try XCTUnwrap(ImageEncoder.photo(from: original)))
        XCTAssertEqual(result.type, .jpeg)
        XCTAssertEqual(result.width, 3_072)
    }

    func testLoadingDoesNotBringBackAnItemRemovedMeanwhile() throws {
        // What `load` guards against: a folder read, then removed before the merge.
        let first = try OutboxStore(root: root)
        let note = try first.addNote("gone")
        let lazy = try OutboxStore(root: root, loadNow: false)
        try FileManager.default.removeItem(at: lazy.folder(for: note.id))
        lazy.load()
        XCTAssertNil(lazy.item(note.id))
    }

    func testAPNGIsKeptAsItIs() throws {
        let original = try image(4_000, 3_000, as: .png)
        XCTAssertEqual(ImageEncoder.photo(from: original), original)
    }

    func testBytesThatAreNotAPictureAreRefused() {
        XCTAssertNil(ImageEncoder.photo(from: Data("not a picture".utf8)))
        XCTAssertFalse(ImageEncoder.isImage(Data("not a picture".utf8)))
    }

    func testASmallJPEGLosesWhereItWasTakenAndKeepsItsPixels() throws {
        let plain = try image(800, 600, as: .jpeg)
        // No place in it: not a byte changes.
        XCTAssertEqual(ImageEncoder.photo(from: plain), plain)

        let source = try XCTUnwrap(CGImageSourceCreateWithData(plain as CFData, nil))
        let frame = try XCTUnwrap(CGImageSourceCreateImageAtIndex(source, 0, nil))
        let located = NSMutableData()
        let destination = try XCTUnwrap(CGImageDestinationCreateWithData(located, UTType.jpeg.identifier as CFString, 1, nil))
        let gps: [CFString: Any] = [kCGImagePropertyGPSLatitude: 51.5, kCGImagePropertyGPSLatitudeRef: "N", kCGImagePropertyGPSLongitude: 0.12, kCGImagePropertyGPSLongitudeRef: "W"]
        CGImageDestinationAddImage(destination, frame, [kCGImagePropertyGPSDictionary: gps] as CFDictionary)
        XCTAssertTrue(CGImageDestinationFinalize(destination))
        XCTAssertNotNil(try properties(located as Data)[kCGImagePropertyGPSDictionary], "the test picture should carry a place")

        let kept = try XCTUnwrap(ImageEncoder.photo(from: located as Data))
        XCTAssertNil(try properties(kept)[kCGImagePropertyGPSDictionary])
        let made = try size(kept)
        XCTAssertTrue(made.type.conforms(to: .jpeg))
        XCTAssertEqual(made.width, 800)
        XCTAssertEqual(made.height, 600)
    }

    private func properties(_ data: Data) throws -> [CFString: Any] {
        let source = try XCTUnwrap(CGImageSourceCreateWithData(data as CFData, nil))
        return try XCTUnwrap(CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any])
    }

    func testAFormatBrowsersDoNotShowBecomesAJPEG() throws {
        let original = try image(800, 600, as: .tiff)
        XCTAssertTrue(ImageEncoder.isImage(original))
        let made = try size(try XCTUnwrap(ImageEncoder.photo(from: original)))
        XCTAssertTrue(made.type.conforms(to: .jpeg))
        XCTAssertEqual(made.width, 800)
        XCTAssertEqual(made.height, 600)
    }

    func testAnItemRemovedIsGoneFromDiskBeforeItIsGoneFromTheList() throws {
        let store = try OutboxStore(root: root)
        let note = try store.addNote("x")
        store.remove(note.id)
        XCTAssertFalse(FileManager.default.fileExists(atPath: store.folder(for: note.id).path))
        store.load()
        XCTAssertNil(store.item(note.id))
    }

    func testACameraFrameIsResizedAndKeepsItsOrientation() throws {
        let source = try XCTUnwrap(CGImageSourceCreateWithData(try image(4_000, 3_000, as: .png) as CFData, nil))
        let frame = try XCTUnwrap(CGImageSourceCreateImageAtIndex(source, 0, nil))
        let kept = try XCTUnwrap(ImageEncoder.photo(from: frame, orientation: 6))
        let result = try size(kept)
        XCTAssertEqual(max(result.width, result.height), 3_072)
        let properties = try XCTUnwrap(CGImageSourceCopyPropertiesAtIndex(try XCTUnwrap(CGImageSourceCreateWithData(kept as CFData, nil)), 0, nil) as? [CFString: Any])
        XCTAssertEqual(properties[kCGImagePropertyOrientation] as? UInt32, 6)
    }

    func testAThumbnailIsSmall() throws {
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        let file = root.appendingPathComponent("image.jpg")
        try image(3_000, 2_000, as: .jpeg).write(to: file)
        let thumb = try XCTUnwrap(ImageEncoder.thumbnail(of: file))
        XCTAssertEqual(try size(thumb).width, 640)
        XCTAssertLessThan(thumb.count, 100_000)
    }
}
