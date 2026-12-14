import Speech
import AVFoundation

@MainActor final class Voice {
    private var engine: AVAudioEngine?
    private var task: SFSpeechRecognitionTask?
    private var timeout: Task<Void, Never>?
    private var generation = UUID()

    func stop() {
        timeout?.cancel()
        timeout = nil
        generation = UUID()
        engine?.stop()
        engine?.inputNode.removeTap(onBus: 0)
        engine = nil
        task?.cancel()
        task = nil
    }

    func start(update: @escaping (String?, String?) -> Void) async {
        let id = generation
        let auth = await withCheckedContinuation { continuation in
            SFSpeechRecognizer.requestAuthorization { continuation.resume(returning: $0) }
        }
        guard generation == id else { return }
        guard auth == .authorized, await AVCaptureDevice.requestAccess(for: .audio) else {
            if generation == id { update(nil, "Allow Speech Recognition and Microphone in System Settings, or type instead.") }
            return
        }
        guard generation == id else { return }
        guard let recognizer = SFSpeechRecognizer(locale: Locale(identifier: "en-US")),
              recognizer.supportsOnDeviceRecognition, recognizer.isAvailable else {
            update(nil, "On-device US English speech is unavailable. Try Mac Dictation or type.")
            return
        }
        let audio = AVAudioEngine()
        let input = audio.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else {
            update(nil, "No microphone input available.")
            return
        }
        let request = SFSpeechAudioBufferRecognitionRequest()
        request.requiresOnDeviceRecognition = true
        request.shouldReportPartialResults = true
        input.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
            request.append(buffer)
        }
        engine = audio
        do { try audio.start() } catch { update(nil, error.localizedDescription); return }
        timeout = Task { [weak self] in
            try? await Task.sleep(for: .seconds(45))
            if self?.generation == id { update(nil, "Listening stopped after 45 seconds. Review your command.") }
        }
        task = recognizer.recognitionTask(with: request) { result, error in
            Task { @MainActor in
                guard self.generation == id else { return }
                update(result?.bestTranscription.formattedString, error?.localizedDescription ?? (result?.isFinal == true ? "" : nil))
            }
        }
    }
}
