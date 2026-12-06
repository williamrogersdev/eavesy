import AVFoundation
import EavesyKit
import Observation
import SwiftUI

/// Plays a recording from the account as it streams: one file, or its
/// minutes one after another. Nothing is downloaded whole.
@MainActor
@Observable
final class RecordingAudio {
    static let speeds: [Float] = [1, 1.5, 2]

    private(set) var playing = false
    private(set) var time: Double = 0
    private(set) var duration: Double
    private(set) var ready = false
    private(set) var failed = false
    private(set) var speed: Float = 1

    private let api: EavesyAPI
    private let recordingId: String
    private var timeline = AudioTimeline(whole: true, parts: [])
    private let player = AVQueuePlayer()
    /// Which part the player's current item is.
    private var position = 0
    /// The items queued, the first being part `start`.
    private var queued: [AVPlayerItem] = []
    private var start = 0
    private var ticker: Any?
    private var ended: NSObjectProtocol?
    private var scrubbing = false

    init(api: EavesyAPI, recordingId: String, knownDuration: Double?) {
        self.api = api
        self.recordingId = recordingId
        duration = knownDuration ?? 0
    }

    func load() async {
        do {
            timeline = try await api.audioParts(recordingId: recordingId)
        } catch {
            // A server without the parts list still has the whole file to try.
            timeline = AudioTimeline(whole: true, parts: [])
        }
        guard !timeline.isEmpty else {
            failed = true
            return
        }
        if let length = timeline.duration { duration = length }
        queue(from: 0, at: 0)
        ticker = player.addPeriodicTimeObserver(forInterval: CMTime(seconds: 0.25, preferredTimescale: 600), queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.tick() }
        }
        ended = NotificationCenter.default.addObserver(forName: AVPlayerItem.didPlayToEndTimeNotification, object: nil, queue: .main) { [weak self] note in
            MainActor.assumeIsolated { self?.itemEnded(note.object as? AVPlayerItem) }
        }
    }

    func toggle() {
        if playing {
            player.pause()
            playing = false
            return
        }
        try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .spokenAudio)
        try? AVAudioSession.sharedInstance().setActive(true)
        player.defaultRate = speed
        player.play()
        player.rate = speed
        playing = true
    }

    func nextSpeed() {
        let all = Self.speeds
        speed = all[((all.firstIndex(of: speed) ?? 0) + 1) % all.count]
        player.defaultRate = speed
        if playing { player.rate = speed }
    }

    /// Dragging the bar: the time follows the finger, and the audio moves when it lets go.
    func scrub(to seconds: Double, done: Bool) {
        scrubbing = !done
        time = seconds
        if done { seek(to: seconds) }
    }

    func seek(to seconds: Double) {
        time = seconds
        let (target, within) = timeline.locate(seconds)
        if timeline.whole || target != position || player.currentItem == nil {
            if !timeline.whole { queue(from: target, at: within) } else { player.seek(to: CMTime(seconds: within, preferredTimescale: 600), toleranceBefore: .zero, toleranceAfter: .zero) }
        } else {
            player.seek(to: CMTime(seconds: within, preferredTimescale: 600), toleranceBefore: .zero, toleranceAfter: .zero)
        }
        if playing { player.rate = speed }
    }

    func stop() {
        player.pause()
        playing = false
        if let ticker { player.removeTimeObserver(ticker) }
        if let ended { NotificationCenter.default.removeObserver(ended) }
        ticker = nil
        ended = nil
        player.removeAllItems()
    }

    /// Lines up the parts from `start` on, the first at `within` seconds.
    private func queue(from start: Int, at within: Double) {
        player.removeAllItems()
        position = start
        self.start = start
        queued = []
        let indices: [Int?] = timeline.whole ? [nil] : timeline.parts[start...].map(\.index)
        for index in indices {
            guard let source = api.audio(recordingId: recordingId, part: index) else { continue }
            let asset = AVURLAsset(url: source.url, options: ["AVURLAssetHTTPHeaderFieldsKey": source.headers])
            let item = AVPlayerItem(asset: asset)
            // Speech sped up keeps its pitch.
            item.audioTimePitchAlgorithm = .timeDomain
            player.insert(item, after: nil)
            queued.append(item)
        }
        if within > 0 {
            player.currentItem?.seek(to: CMTime(seconds: within, preferredTimescale: 600), toleranceBefore: .zero, toleranceAfter: .zero, completionHandler: nil)
        }
    }

    private func tick() {
        guard let item = player.currentItem else { return }
        switch item.status {
        case .failed:
            failed = true
            playing = false
            return
        case .readyToPlay:
            ready = true
        default:
            break
        }
        if timeline.whole, item.duration.isNumeric { duration = item.duration.seconds }
        guard !scrubbing else { return }
        let within = item.currentTime().seconds
        if within.isFinite { time = timeline.time(position: position, within: within) }
    }

    private func itemEnded(_ item: AVPlayerItem?) {
        // Every player's items post this; only ours count.
        guard let item, let at = queued.firstIndex(where: { $0 === item }) else { return }
        if at == queued.count - 1 {
            playing = false
            time = duration
            // Played to the end: start over on the next tap, from a fresh queue.
            if !timeline.whole { queue(from: 0, at: 0) } else { player.seek(to: .zero) }
            time = 0
        } else {
            // The queue moves on by itself; the clock follows it.
            position = start + at + 1
        }
    }
}

/// Play, pause, scrub and speed for a recording, above its summary.
struct RecordingPlayer: View {
    @Environment(AppModel.self) private var model
    let recordingId: String
    let knownDuration: Double?
    @State private var audio: RecordingAudio?

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let audio, audio.failed {
                Text("Couldn't play this recording. Check your connection, then open it again.")
                    .font(.subheadline)
                    .foregroundStyle(Ev.ink2)
            } else {
                HStack(spacing: 14) {
                    Button { audio?.toggle() } label: {
                        Image(systemName: audio?.playing == true ? "pause.fill" : "play.fill")
                            .font(.system(size: 18, weight: .bold))
                            .foregroundStyle(Ev.onCoat)
                            .frame(width: 46, height: 46)
                            .background(Ev.coat, in: Circle())
                    }
                    .buttonStyle(.plain)
                    .disabled(audio == nil || model.isRecording)
                    .accessibilityLabel(audio?.playing == true ? "Pause" : "Play")

                    VStack(spacing: 2) {
                        Slider(
                            value: Binding(get: { audio?.time ?? 0 }, set: { audio?.scrub(to: $0, done: false) }),
                            in: 0...max(audio?.duration ?? knownDuration ?? 1, 1),
                            onEditingChanged: { editing in if !editing, let audio { audio.scrub(to: audio.time, done: true) } }
                        )
                        .tint(Ev.voice)
                        .accessibilityLabel("Position")
                        HStack {
                            Text(Self.clock(audio?.time ?? 0))
                            Spacer()
                            Text(Self.clock(audio?.duration ?? knownDuration ?? 0))
                        }
                        .font(Ev.small)
                        .foregroundStyle(Ev.ink3)
                        .monospacedDigit()
                    }

                    Button { audio?.nextSpeed() } label: {
                        Text(Self.speedLabel(audio?.speed ?? 1))
                            .font(Ev.ui.monospacedDigit())
                            .foregroundStyle(Ev.ink)
                            .frame(minWidth: 44, minHeight: 32)
                            .background(Ev.well, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Playback speed \(Self.speedLabel(audio?.speed ?? 1))")
                }
            }
        }
        .padding(14)
        .background(Ev.well.opacity(0.5), in: RoundedRectangle(cornerRadius: Ev.rPanel, style: .continuous))
        .task(id: recordingId) {
            let audio = RecordingAudio(api: model.api, recordingId: recordingId, knownDuration: knownDuration)
            self.audio = audio
            await audio.load()
        }
        .onDisappear { audio?.stop() }
    }

    static func clock(_ seconds: Double) -> String {
        guard seconds.isFinite else { return "0:00" }
        let total = Int(seconds.rounded(.down))
        return total >= 3_600
            ? String(format: "%d:%02d:%02d", total / 3_600, (total / 60) % 60, total % 60)
            : String(format: "%d:%02d", total / 60, total % 60)
    }

    static func speedLabel(_ speed: Float) -> String {
        speed == 1 ? "1×" : speed == 2 ? "2×" : "1.5×"
    }
}
