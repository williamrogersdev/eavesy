import AVFoundation
import XCTest

@testable import SwiftAudio

private final class Sink {
  let lock = NSLock()
  var log: [[String: Any]] = []
  func record(_ event: [String: Any]) { lock.withLock { log.append(event) } }
  var all: [[String: Any]] { lock.withLock { log } }
}

final class SyntheticSpeechTests: XCTestCase {
  func testFinalization() async throws {
    guard #available(macOS 26, *) else { throw XCTSkip() }
    let folder = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("Clips")
    let count = try FileManager.default.contentsOfDirectory(atPath: folder.path).filter {
      $0.hasSuffix(".wav")
    }.count
    XCTAssertGreaterThan(count, 0)
    for i in 0..<count {
      do {
        try await measureClip(i, in: folder)
      } catch {
        XCTFail("Synthetic clip \(i) failed: \(error)")
      }
    }
  }

  @available(macOS 26, *)
  private func measureClip(_ i: Int, in folder: URL) async throws {
    let file = try AVAudioFile(forReading: folder.appendingPathComponent("\(i).wav"))
    let audio = try XCTUnwrap(
      AVAudioPCMBuffer(
        pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length)))
    try file.read(into: audio)
    XCTAssertEqual(audio.format.sampleRate, 48000)
    XCTAssertEqual(audio.format.channelCount, 1)
    let samples = Array(
      UnsafeBufferPointer(start: audio.floatChannelData![0], count: Int(audio.frameLength)))
    let engine = try await AnalyzerEngine.forBenchmark(preview: true)
    let sink = Sink()
    let captions = LiveCaptions(track: "mic", emit: sink.record) { ready in
      ready(.success(engine))
    }
    let start = DispatchTime.now().uptimeNanoseconds
    for index in stride(from: 0, to: samples.count, by: 960) {
      let end = min(index + 960, samples.count)
      let target = start + UInt64(end) * 1_000_000_000 / 48000
      let now = DispatchTime.now().uptimeNanoseconds
      if now < target { try await Task.sleep(nanoseconds: target - now) }
      captions.feed(Array(samples[index..<end]), atMs: Int64(index / 48))
    }
    let stop = DispatchTime.now().uptimeNanoseconds
    captions.finish(timeout: AudioRecorder.captionFinishTimeout)
    let ms = Double(DispatchTime.now().uptimeNanoseconds - stop) / 1e6
    let events = sink.all
    let done = try XCTUnwrap(events.last(where: { $0["event"] as? String == "captions_done" }))
    let words = events.filter { $0["final"] as? Bool == true }.compactMap {
      $0["text"] as? String
    }.joined(separator: " ")
    let row: [String: Any] = [
      "id": i, "audio_ms": samples.count / 48, "finish_ms": ms, "text": words, "status": done,
    ]
    try JSONSerialization.data(withJSONObject: row).write(
      to: folder.appendingPathComponent("\(i).json"))
    print("Clip", i, ms, words)
    XCTAssertEqual(done["dropped"] as? Int, 0)
    XCTAssertEqual(done["failed"] as? Bool, false)
    XCTAssertEqual(done["timedOut"] as? Bool, false)
    XCTAssertFalse(words.isEmpty, "No final words for synthetic clip \(i)")
  }
}
