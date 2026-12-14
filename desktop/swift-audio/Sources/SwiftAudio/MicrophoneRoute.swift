import AVFoundation
import Foundation

/// Audio capture survives a route change. The writer, caption stream and
/// system track stay open while the microphone reconnects.
final class MicrophoneRoute {
    private let queue = DispatchQueue(label: "com.eavesy.swiftaudio.route")
    private var timer: DispatchSourceTimer?
    private var active: MicWarmup?
    private var waiting = false
    private var stopped = false
    private var warnedAboutSwitch = false

    enum Decision { case keep, wait, reopen }

    static func decide(current: String?, running: Bool, next: String?) -> Decision {
        guard let next else { return .wait }
        return running && current == next ? .keep : .reopen
    }

    func start(delegate: AVCaptureAudioDataOutputSampleBufferDelegate, outputQueue: DispatchQueue,
               prepared: MicWarmup? = nil) {
        queue.sync {
            guard !stopped, timer == nil else { return }
            guard let device = AVCaptureDevice.default(for: .audio) else {
                fail("No microphone available. Connect a microphone and try again.")
            }
            if let prepared, prepared.matches(device) {
                attach(prepared, delegate, outputQueue)
            } else {
                prepared?.release()
            }
            if active == nil, let fresh = MicWarmup.prepare() { attach(fresh, delegate, outputQueue) }
            guard active != nil else { fail("Could not start the microphone. Check the selected input device.") }
            let timer = DispatchSource.makeTimerSource(queue: queue)
            timer.schedule(deadline: .now() + 1, repeating: 1, leeway: .milliseconds(150))
            timer.setEventHandler { [weak self, weak delegate] in
                guard let self, let delegate, self.timer != nil else { return }
                self.check(delegate, outputQueue)
            }
            self.timer = timer
            timer.resume()
        }
    }

    private func attach(_ input: MicWarmup, _ delegate: AVCaptureAudioDataOutputSampleBufferDelegate,
                        _ outputQueue: DispatchQueue) {
        input.output.setSampleBufferDelegate(delegate, queue: outputQueue)
        input.session.startRunning()
        if input.session.isRunning {
            active = input
        } else {
            input.output.setSampleBufferDelegate(nil, queue: nil)
            input.release()
        }
    }

    private func detach() {
        active?.output.setSampleBufferDelegate(nil, queue: nil)
        active?.release()
        active = nil
    }

    private func check(_ delegate: AVCaptureAudioDataOutputSampleBufferDelegate, _ outputQueue: DispatchQueue) {
        let device = AVCaptureDevice.default(for: .audio)
        let next = device?.isConnected == true ? device?.uniqueID : nil
        switch Self.decide(current: active?.deviceID, running: active?.session.isRunning == true, next: next) {
        case .keep: warnedAboutSwitch = false; return
        case .wait: detach()
        case .reopen:
            // Prepare the replacement before releasing a still usable input.
            if let fresh = MicWarmup.prepare() {
                detach()
                attach(fresh, delegate, outputQueue)
            } else if active?.session.isRunning != true {
                detach()
            } else {
                if !warnedAboutSwitch {
                    EventEmitter.emit(["event": "mic_route", "message": "Couldn’t switch microphones. Still recording from the previous input."])
                    warnedAboutSwitch = true
                }
                return
            }
        }
        warnedAboutSwitch = false
        if active != nil {
            EventEmitter.emit(["event": "mic_route", "message": waiting
                ? "Microphone reconnected. Check the recording for a gap."
                : "Recording from the new default microphone."])
            waiting = false
        } else if !waiting {
            waiting = true
            EventEmitter.emit(["event": "mic_route", "message": "Microphone disconnected. Waiting for an input."])
        }
    }

    func stop(forSleep: Bool = false) {
        queue.sync {
            if !forSleep { stopped = true }
            timer?.cancel()
            timer = nil
            detach()
        }
    }
}
