import AVFoundation
import CoreMedia
import XCTest
@testable import SwiftAudio

final class AudioFileTests: XCTestCase {
    private let queue = DispatchQueue(label: "audio-file-tests")
    private var url: URL!
    private var writers: [AVAssetWriter] = []

    override func setUp() {
        url = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID().uuidString).m4a")
        writers = []
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: url)
    }

    private func pair() -> AudioFile.Pair? {
        guard let pair = AudioRecorder.makeWriter(url: url) else { return nil }
        writers.append(pair.0)
        return pair
    }

    /// 10 ms of a tone.
    private func buffer(_ index: Int) -> CMSampleBuffer {
        let samples = (0..<480).map { Float(sin(Double(index * 480 + $0) * 0.06)) * 0.3 }
        return AudioRecorder.sampleBuffer(
            samples, pts: CMTime(value: CMTimeValue(index * 480), timescale: 48_000))!
    }

    private func finish(_ file: AudioFile) -> Bool {
        let finished = expectation(description: "finished")
        var ok = false
        queue.async { file.finish { ok = $0; _ = $1; finished.fulfill() } }
        wait(for: [finished], timeout: 10)
        return ok
    }

    private func seconds() throws -> Double {
        let audio = try AVAudioFile(forReading: url)
        return Double(audio.length) / audio.processingFormat.sampleRate
    }

    func testAWriterThatFailsAtTheStartLosesOnlyOneBuffer() throws {
        var lost = 0
        let file = try XCTUnwrap(AudioFile(queue: queue, make: pair, onProblem: { _ in lost += 1 }))
        queue.sync {
            file.append(self.buffer(0))
            // Like macOS rejecting the first buffer: the writer is over.
            self.writers[0].cancelWriting()
            for i in 1..<200 { file.append(self.buffer(i)) }
        }
        XCTAssertTrue(finish(file))
        XCTAssertEqual(file.restarts, 1)
        XCTAssertEqual(lost, 0)
        XCTAssertEqual(try seconds(), 1.99, accuracy: 0.1)
    }

    func testAShortRecordingWhoseWriterFailedIsRestartedAtTheEnd() throws {
        let file = try XCTUnwrap(AudioFile(queue: queue, make: pair, onProblem: { _ in }))
        queue.sync {
            for i in 0..<30 { file.append(self.buffer(i)) }
            self.writers[0].cancelWriting()
        }
        XCTAssertTrue(finish(file))
        XCTAssertEqual(try seconds(), 0.29, accuracy: 0.1)
    }

    /// Wherever the refused buffer is, dropping the first and last taken in
    /// turn reaches it without giving up the file.
    func testARefusedBufferIsFoundWhereverItIs() {
        for culprit in 0..<100 {
            var buffers = Array(0..<100)
            var restarts = 0
            while let at = buffers.firstIndex(of: culprit) {
                restarts += 1
                let rest = buffers[(at + 1)...]
                buffers = AudioFile.withoutSuspect(Array(buffers[...at]), restart: restarts) + rest
            }
            XCTAssertLessThanOrEqual(restarts, 2)
            XCTAssertGreaterThanOrEqual(buffers.count, 98)
        }
    }

    func testALaterFailureIsReportedOnce() throws {
        var lost = 0
        let file = try XCTUnwrap(AudioFile(queue: queue, make: pair, onProblem: { _ in lost += 1 }))
        for i in 0..<150 { queue.sync { file.append(self.buffer(i)) } }
        // Let the encoder take everything, so the replay window has passed.
        var next = 150
        let drained = Date().addingTimeInterval(5)
        while Date() < drained, queue.sync(execute: { file.canReplay }) {
            queue.sync { file.append(self.buffer(next)) }
            next += 1
            usleep(5_000)
        }
        XCTAssertFalse(queue.sync { file.canReplay }, "the replay window never passed")
        queue.sync {
            self.writers[0].cancelWriting()
            for i in next..<(next + 9) { file.append(self.buffer(i)) }
        }
        XCTAssertFalse(finish(file))
        XCTAssertEqual(lost, 1)
        XCTAssertEqual(file.restarts, 0)
    }

    func testACopyKeepsFormatTimeAndSound() throws {
        let original = buffer(3)
        let copy = try XCTUnwrap(AudioFile.copy(original))
        XCTAssertFalse(copy === original)
        XCTAssertEqual(CMSampleBufferGetNumSamples(copy), 480)
        XCTAssertEqual(
            CMSampleBufferGetPresentationTimeStamp(copy), CMSampleBufferGetPresentationTimeStamp(original))
        // The channel pointers are only good while their buffers live.
        let before = try XCTUnwrap(AudioRecorder.toFloatBuffer(original))
        let after = try XCTUnwrap(AudioRecorder.toFloatBuffer(copy))
        try withExtendedLifetime((before, after)) {
            let a = try XCTUnwrap(before.floatChannelData)
            let b = try XCTUnwrap(after.floatChannelData)
            XCTAssertEqual(a[0][100], b[0][100])
        }
    }

    func testSoundOnNumberedChannelsIsKept() throws {
        try checkSoundIsKept(XCTUnwrap(AVAudioChannelLayout(layoutTag: kAudioChannelLayoutTag_DiscreteInOrder | 2)))
    }

    /// Left and right, but described one by one: what the test VM's mic sends.
    func testSoundOnDescribedChannelsIsKept() throws {
        let size = MemoryLayout<AudioChannelLayout>.size + MemoryLayout<AudioChannelDescription>.stride
        let raw = UnsafeMutableRawPointer.allocate(byteCount: size, alignment: 16)
        defer { raw.deallocate() }
        raw.initializeMemory(as: UInt8.self, repeating: 0, count: size)
        let layout = raw.assumingMemoryBound(to: AudioChannelLayout.self)
        layout.pointee.mChannelLayoutTag = kAudioChannelLayoutTag_UseChannelDescriptions
        layout.pointee.mNumberChannelDescriptions = 2
        let first = try XCTUnwrap(MemoryLayout<AudioChannelLayout>.offset(of: \.mChannelDescriptions))
        let described = (raw + first).assumingMemoryBound(to: AudioChannelDescription.self)
        described[0].mChannelLabel = kAudioChannelLabel_Left
        described[1].mChannelLabel = kAudioChannelLabel_Right
        try checkSoundIsKept(AVAudioChannelLayout(layout: layout))
    }

    private func checkSoundIsKept(_ layout: AVAudioChannelLayout) throws {
        for (sample, interleaved) in [(AVAudioCommonFormat.pcmFormatFloat32, false), (.pcmFormatFloat32, true), (.pcmFormatInt16, true)] {
            for rate in [48_000.0, 44_100] {
                let format = AVAudioFormat(commonFormat: sample, sampleRate: rate, interleaved: interleaved, channelLayout: layout)
                let pcm = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 480))
                pcm.frameLength = 480
                // Sound on the first channel only: a mic in input 1.
                for frame in 0..<480 {
                    for channel in 0..<2 {
                        let value: Float = channel == 0 ? 0.5 : 0
                        pcm.floatChannelData?[channel][frame * pcm.stride] = value
                        pcm.int16ChannelData?[channel][frame * pcm.stride] = Int16(value * 32_767)
                    }
                }
                let buffer = try XCTUnwrap(AudioRecorder.toCMSampleBuffer(pcm, pts: .zero, format: format.formatDescription))
                let mono = try XCTUnwrap(AudioRecorder.toFloatBuffer(buffer))
                try withExtendedLifetime(mono) {
                    let data = try XCTUnwrap(mono.floatChannelData)
                    XCTAssertEqual(mono.format.channelCount, 1)
                    XCTAssertEqual(data[0][Int(mono.frameLength) / 2], 0.25, accuracy: 0.02)
                }
            }
        }
    }
}
