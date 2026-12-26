import AVFoundation
import CoreMedia
import Foundation

/// One audio file being written. AVAssetWriter can reject a sample and then
/// takes nothing more, for good. When that happens in the first second (seen
/// with the very first microphone buffer), the file is started again from the
/// audio kept here, so nothing said is lost. Use it from one queue only.
final class AudioFile {
    typealias Pair = (AVAssetWriter, AVAssetWriterInput)

    static let replayWindowSec: Double = 1
    static let maxRestarts = 8
    /// How long `finish` waits for the encoder to take what is queued.
    static let drainTimeout: TimeInterval = 2
    private static let maxPending = 1_000

    private let queue: DispatchQueue
    private let make: () -> Pair?
    private let onLost: (String) -> Void
    private var pair: Pair
    private var started = false
    /// Buffers the writer has not taken yet.
    private var pending: [CMSampleBuffer] = []
    /// Buffers it took, until the replay window has passed. Nil once it has.
    private var early: [CMSampleBuffer]? = []
    var canReplay: Bool { early != nil }
    private(set) var restarts = 0
    private(set) var lost = false

    init?(queue: DispatchQueue, make: @escaping () -> Pair?, onLost: @escaping (String) -> Void) {
        guard let pair = make() else { return nil }
        self.queue = queue
        self.make = make
        self.onLost = onLost
        self.pair = pair
    }

    func append(_ buffer: CMSampleBuffer) {
        guard !lost else { return }
        // The capture's own buffer goes back to its pool; keep a copy.
        pending.append(Self.copy(buffer) ?? buffer)
        if pending.count > Self.maxPending { pending.removeFirst() }
        pump()
    }

    /// `done` is told whether the file is complete, and why not. It is called
    /// on the queue.
    func finish(_ done: @escaping (Bool, String?) -> Void) {
        drain(until: Date().addingTimeInterval(Self.drainTimeout), done)
    }

    private func drain(until deadline: Date, _ done: @escaping (Bool, String?) -> Void) {
        pump()
        guard !lost, started else {
            done(false, reason)
            return
        }
        if !pending.isEmpty, Date() < deadline {
            queue.asyncAfter(deadline: .now() + 0.005) { self.drain(until: deadline, done) }
            return
        }
        let (writer, input) = pair
        input.markAsFinished()
        writer.finishWriting {
            self.queue.async {
                if writer.status == .completed {
                    done(true, nil)
                } else if self.restart() {
                    // It failed on a buffer it had taken without complaint.
                    self.finish(done)
                } else {
                    done(false, self.reason)
                }
            }
        }
    }

    private var reason: String? { pair.0.error?.localizedDescription }

    private func pump() {
        while !lost {
            guard let next = pending.first else {
                if started, pair.0.status != .writing, restart() { continue }
                return
            }
            if !started {
                started = true
                pair.0.startWriting()
                if pair.0.status == .writing {
                    pair.0.startSession(atSourceTime: CMSampleBufferGetPresentationTimeStamp(next))
                }
            }
            guard pair.0.status == .writing else {
                if restart() { continue }
                return
            }
            guard pair.1.isReadyForMoreMediaData else { return }
            pending.removeFirst()
            keep(next)
            _ = pair.1.append(next)
        }
    }

    private func keep(_ buffer: CMSampleBuffer) {
        guard let first = early?.first else {
            early?.append(buffer)
            return
        }
        let elapsed = CMTimeGetSeconds(CMTimeSubtract(
            CMSampleBufferGetPresentationTimeStamp(buffer), CMSampleBufferGetPresentationTimeStamp(first)))
        if elapsed > Self.replayWindowSec { early = nil } else { early?.append(buffer) }
    }

    /// Start the file again without its first buffer, the likely culprit.
    private func restart() -> Bool {
        guard !lost else { return false }
        let failed = pair.0
        let detail = failed.error.map { String(describing: $0) } ?? "status \(failed.status.rawValue)"
        guard let early, restarts < Self.maxRestarts, let fresh = make() else {
            lost = true
            pending = []
            self.early = nil
            onLost(reason ?? "the audio file could not be written")
            return false
        }
        restarts += 1
        FileHandle.standardError.write(Data(
            "audio writer failed, starting it again (\(restarts)), first buffer \(early.first.map(Self.describe) ?? "none"): \(detail)\n".utf8))
        pending = Array(early.dropFirst()) + pending
        self.early = []
        pair = fresh
        started = false
        return true
    }

    private static func describe(_ buffer: CMSampleBuffer) -> String {
        guard let format = CMSampleBufferGetFormatDescription(buffer),
            let asbd = CMAudioFormatDescriptionGetStreamBasicDescription(format)?.pointee
        else { return "of unknown format" }
        return "\(CMSampleBufferGetNumSamples(buffer)) frames, \(Int(asbd.mSampleRate)) Hz, "
            + "\(asbd.mChannelsPerFrame) ch, \(asbd.mBitsPerChannel) bit, flags \(asbd.mFormatFlags)"
    }

    /// The same PCM in memory of our own, in the same format and at the same time.
    static func copy(_ buffer: CMSampleBuffer) -> CMSampleBuffer? {
        guard let format = CMSampleBufferGetFormatDescription(buffer),
            let asbd = CMAudioFormatDescriptionGetStreamBasicDescription(format)?.pointee,
            asbd.mFormatID == kAudioFormatLinearPCM, asbd.mSampleRate > 0
        else { return nil }
        let frames = CMSampleBufferGetNumSamples(buffer)
        guard frames > 0,
            let pcm = AVAudioPCMBuffer(
                pcmFormat: AVAudioFormat(cmAudioFormatDescription: format),
                frameCapacity: AVAudioFrameCount(frames))
        else { return nil }
        pcm.frameLength = AVAudioFrameCount(frames)
        guard CMSampleBufferCopyPCMDataIntoAudioBufferList(
            buffer, at: 0, frameCount: Int32(frames), into: pcm.mutableAudioBufferList) == noErr
        else { return nil }
        return AudioRecorder.toCMSampleBuffer(
            pcm, pts: CMSampleBufferGetPresentationTimeStamp(buffer), format: format)
    }
}
