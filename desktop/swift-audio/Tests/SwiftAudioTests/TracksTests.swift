import CoreMedia
import XCTest
@testable import SwiftAudio

final class TracksTests: XCTestCase {
    func testInvalidLevelsCannotTerminateTheRecorder() {
        for invalid in [Double.nan, .infinity, -.infinity] {
            XCTAssertNil(EventEmitter.line(["event": "level", "rms": invalid]))
            XCTAssertEqual(EventEmitter.meterValue(invalid), 0)
        }
        XCTAssertEqual(EventEmitter.meterValue(-1), 0)
        XCTAssertEqual(EventEmitter.meterValue(0.25), 0.25)
        XCTAssertEqual(EventEmitter.meterValue(2), 1)
        XCTAssertNotNil(EventEmitter.line(["event": "level", "rms": 0.25]))
    }

    func testInvalidSamplesDoNotMaskSpeechOrPoisonSegmentMetadata() {
        var level = TrackLevel()
        var frame = [Float](repeating: .nan, count: TrackLevel.frameSamples)
        frame[0] = 0.25
        frame[1] = .infinity
        level.observe(frame)
        XCTAssertEqual(level.activeMs, 0)
        XCTAssertEqual(level.peakRms, 0)
        for i in 0..<240 { frame[i] = 0.25 }
        level.observe(frame)
        XCTAssertEqual(level.activeMs, 5)
        XCTAssertEqual(level.peakRms, 0.25, accuracy: 0.001)
        XCTAssertNotNil(EventEmitter.line(["peakRms": level.peakRms]))
    }

    func testSegmentSurvivesMissingRecoveryFile() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let sidecar = dir.appendingPathComponent("segment.json")
        let manifest = ["path": "segment.m4a"]
        var failures: [String] = []
        let event = EventEmitter.segmentEvent(manifest, sidecar: sidecar) { failures.append($0) }
        XCTAssertEqual(failures.count, 1)
        XCTAssertEqual(event["sidecarMissing"] as? Bool, true)
        XCTAssertEqual(event["event"] as? String, "segment")
        XCTAssertEqual(event["path"] as? String, manifest["path"])
        XCTAssertNotNil(EventEmitter.line(event))

        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: dir) }
        let saved = EventEmitter.segmentEvent(manifest, sidecar: sidecar) { XCTFail($0) }
        XCTAssertNil(saved["sidecarMissing"])
        XCTAssertEqual(try Data(contentsOf: sidecar), EventEmitter.line(manifest))
    }

    func testPCMLevelAcrossMemoryBlocks() throws {
        var buffer: CMBlockBuffer?
        XCTAssertEqual(CMBlockBufferCreateEmpty(allocator: nil, capacity: 2, flags: 0,
            blockBufferOut: &buffer), noErr)
        let block = try XCTUnwrap(buffer)
        func append(_ samples: [Float]) throws {
            let offset = CMBlockBufferGetDataLength(block)
            try samples.withUnsafeBytes { bytes in
                XCTAssertEqual(CMBlockBufferAppendMemoryBlock(block, memoryBlock: nil,
                    length: bytes.count, blockAllocator: kCFAllocatorDefault, customBlockSource: nil,
                    offsetToData: 0, dataLength: bytes.count, flags: 0), noErr)
                let source = try XCTUnwrap(bytes.baseAddress)
                XCTAssertEqual(CMBlockBufferReplaceDataBytes(with: source, blockBuffer: block,
                    offsetIntoDestination: offset, dataLength: bytes.count), noErr)
            }
        }
        try append([.nan, .infinity, -.infinity])
        XCTAssertEqual(AudioRecorder.pcmLevel(block, isFloat: true), 0)
        try append([0.25, -0.25])
        XCTAssertFalse(CMBlockBufferIsRangeContiguous(block, atOffset: 0, length: 20))
        XCTAssertEqual(AudioRecorder.pcmLevel(block, isFloat: true), 0.25)
    }

    func testShortMicPullIsPaddedToSystemLength() {
        let chunk = splitChunk(system: [0.1, 0.2, 0.3], mic: [0.5])
        XCTAssertEqual(chunk.mic, [0.5, 0, 0])
        XCTAssertEqual(chunk.system, [0.1, 0.2, 0.3])
        XCTAssertEqual(chunk.mix.count, 3)
        XCTAssertEqual(chunk.mix[0], 0.6, accuracy: 1e-6)
    }

    func testTracksStayIndependentOfTheMix() {
        let chunk = splitChunk(system: [0.9], mic: [0.9])
        XCTAssertEqual(chunk.mix, [1.0])
        XCTAssertEqual(chunk.mic, [0.9])
        XCTAssertEqual(chunk.system, [0.9])
    }

    func testSilenceHasNoActiveTime() {
        var level = TrackLevel()
        level.observe([Float](repeating: 0.0005, count: 48_000))
        XCTAssertEqual(level.activeMs, 0)
        XCTAssertLessThan(level.peakRms, TrackLevel.activeThreshold)
    }

    func testSpeechLevelCountsAcrossBufferBoundaries() {
        var level = TrackLevel()
        let second = (0..<48_000).map { i -> Float in i % 2 == 0 ? 0.1 : -0.1 }
        var offset = 0
        while offset < second.count {
            let end = min(offset + 1_000, second.count)
            level.observe(Array(second[offset..<end]))
            offset = end
        }
        XCTAssertEqual(level.activeMs, 33 * 30)
        XCTAssertEqual(level.peakRms, 0.1, accuracy: 1e-6)
    }

    func testQuietSpeechStillCountsAsActive() {
        var level = TrackLevel()
        level.observe([Float](repeating: 0.006, count: 48_000))
        XCTAssertEqual(level.activeMs, 33 * 30)
    }
}
