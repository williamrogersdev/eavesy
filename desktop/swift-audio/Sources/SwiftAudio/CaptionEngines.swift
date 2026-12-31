import AVFoundation
import Foundation
import Speech

/// Picks the best on-device recognizer for a locale: SpeechAnalyzer where the
/// OS and its model are ready, otherwise SFSpeechRecognizer forced on-device.
/// Never prompts: Speech Recognition is asked for up front (setup, or turning
/// captions on, through `--preflight --need-speech`), so a recording that has
/// no answer yet simply runs without captions.
enum CaptionEngines {
    static func make(
        locale: Locale,
        vocabulary: [String] = [],
        preview: Bool,
        spell: Bool = false,
        completion: @escaping (Result<SpeechEngine, CaptionUnavailable>) -> Void
    ) {
        // Asking without a usage description kills the process (TCC), so check first.
        guard Bundle.main.object(forInfoDictionaryKey: "NSSpeechRecognitionUsageDescription") != nil else {
            completion(.failure(CaptionUnavailable(reason: "speech recognition usage description missing")))
            return
        }
        authorize { authorized in
            // Both engines are speech recognition as far as the user is
            // concerned, so neither runs without their permission.
            guard authorized else {
                completion(.failure(CaptionUnavailable(reason: "speech recognition not authorized")))
                return
            }
            Task {
                #if compiler(>=6.2)
                    if #available(macOS 26.0, *) {
                        switch await AnalyzerEngine.make(
                            locale: locale, vocabulary: vocabulary, preview: preview, spell: spell)
                        {
                        case .success(let engine):
                            completion(.success(engine))
                            return
                        case .failure(let unavailable):
                            EventEmitter.warning("speech analyzer unavailable: \(unavailable.reason)")
                        }
                    }
                #endif
                completion(SFSpeechEngine.make(locale: locale, vocabulary: vocabulary))
            }
        }
    }

    private static func authorize(_ next: @escaping (Bool) -> Void) {
        switch SFSpeechRecognizer.authorizationStatus() {
        case .authorized:
            next(true)
        default:
            next(false)
        }
    }
}

/// SFSpeechRecognizer with on-device recognition required. A request only
/// settles its text when its audio ends, so the request is rolled over after
/// `rolloverMs` of audio to turn partials into finals as the recording goes.
/// It rolls over at the next pause, so no word is cut in half, and at
/// `rolloverCapMs` whatever is being said.
final class SFSpeechEngine: SpeechEngine {
    static let rolloverMs: Int64 = 30_000
    static let rolloverCapMs: Int64 = 45_000
    /// How long the audio has to stay below `pauseRms` to count as a pause.
    static let pauseMs: Int64 = 250
    static let pauseRms: Float = 0.01

    let name = "sfspeech"
    private let recognizer: SFSpeechRecognizer
    private let vocabulary: [String]
    private let lock = NSLock()
    private weak var sink: CaptionSink?
    private var current: Window?
    // A rolled-over request still owns words. Keep its window alive until
    // its final callback; the task callback deliberately captures it weakly.
    private var drainingWindows: [Window] = []
    private var finishing: (() -> Void)?
    private var open = 0

    private final class Window {
        let request = SFSpeechAudioBufferRecognitionRequest()
        var task: SFSpeechRecognitionTask?
        let startMs: Int64
        var lastMs: Int64
        var quietMs: Int64 = 0
        var span = Span()
        var settled = false

        init(startMs: Int64, vocabulary: [String]) {
            self.startMs = startMs
            self.lastMs = startMs
            request.contextualStrings = vocabulary
            request.requiresOnDeviceRecognition = true
            request.shouldReportPartialResults = true
            request.addsPunctuation = true
            request.taskHint = .dictation
        }
    }

    static func make(locale: Locale, vocabulary: [String] = []) -> Result<SpeechEngine, CaptionUnavailable> {
        guard let recognizer = SFSpeechRecognizer(locale: locale) else {
            return .failure(CaptionUnavailable(reason: "no recognizer for \(locale.identifier)"))
        }
        guard recognizer.supportsOnDeviceRecognition else {
            return .failure(CaptionUnavailable(reason: "on-device recognition unsupported for \(locale.identifier)"))
        }
        return .success(SFSpeechEngine(recognizer: recognizer, vocabulary: vocabulary))
    }

    private init(recognizer: SFSpeechRecognizer, vocabulary: [String]) {
        self.recognizer = recognizer
        self.vocabulary = vocabulary
    }

    func start(sink: CaptionSink) throws {
        self.sink = sink
    }

    func append(_ buffer: AVAudioPCMBuffer, atMs: Int64) throws {
        lock.lock()
        defer { lock.unlock() }
        let window = current ?? openWindow(atMs: atMs)
        window.request.append(buffer)
        let durationMs = Int64(Double(buffer.frameLength) / buffer.format.sampleRate * 1000)
        window.lastMs = atMs + durationMs
        let quiet = Self.rms(buffer) < Self.pauseRms
        window.quietMs = quiet ? window.quietMs + durationMs : 0
        if !quiet { window.span.sound(fromMs: atMs, toMs: window.lastMs) }
        if Self.rollsOver(elapsedMs: window.lastMs - window.startMs, quietMs: window.quietMs) {
            window.request.endAudio()
            current = nil
        }
    }

    /// Sorts a request's lines into phrases. Only the lines that settle something come with
    /// times (the rest say 0 to 0), and after one of those, once you've paused, the text
    /// starts over with what you say next. A phrase is told apart by where it starts, so
    /// each goes by when there was sound and keeps the start it first gave.
    struct Span {
        struct Line: Equatable {
            var text: String
            var startMs: Int64
            var endMs: Int64
        }

        private var soundMs: (first: Int64, last: Int64)?
        private var startMs: Int64?
        private var settled: Line?

        mutating func sound(fromMs: Int64, toMs: Int64) {
            soundMs = (soundMs?.first ?? fromMs, toMs)
        }

        /// `timedMs` is where the recognizer says the words are, when it does. `ended` is the
        /// phrase before this one, when this line starts another: no more of it will come.
        mutating func line(
            _ text: String, openedMs: Int64, heardMs: Int64, timedMs: (start: Int64, end: Int64)?
        ) -> (ended: Line?, line: Line) {
            var ended: Line?
            // By its times when it has them, or else by its words.
            if let before = settled,
                timedMs.map({ $0.start >= before.endMs }) ?? !Self.goesOn(before.text, text)
            {
                ended = before
                startMs = max(timedMs?.start ?? soundMs?.first ?? before.endMs, before.endMs)
            }
            let start = startMs ?? timedMs?.start ?? soundMs?.first ?? openedMs
            startMs = start
            let line = Line(text: text, startMs: start, endMs: max(start, timedMs?.end ?? soundMs?.last ?? heardMs))
            settled = timedMs == nil ? nil : line
            // Sound from here on may be the next phrase's.
            if timedMs != nil { soundMs = nil }
            return (ended, line)
        }

        /// Whether `after` is `before` with more to it, not the text starting over. Told by
        /// spelling, since a word that's heard again better looks much like the first try
        /// ("note", "notes") and another word doesn't ("notes", "calendar"). One letter in
        /// six may be added, dropped or changed, wherever it is.
        static func goesOn(_ before: String, _ after: String) -> Bool {
            let (old, new) = (letters(before), letters(after))
            // Row by row, the fewest changes from the start of `old` to each start of `new`.
            var changes = Array(0...new.count)
            for (row, letter) in old.enumerated() {
                var diagonal = changes[0]
                changes[0] = row + 1
                for column in new.indices {
                    let above = changes[column + 1]
                    changes[column + 1] = min(
                        diagonal + (new[column] == letter ? 0 : 1), above + 1, changes[column] + 1)
                    diagonal = above
                }
            }
            return (changes.min() ?? 0) <= old.count / 6
        }

        private static func letters(_ text: String) -> [Character] {
            Array(text.lowercased().filter { $0.isLetter || $0.isNumber })
        }
    }

    static func rollsOver(elapsedMs: Int64, quietMs: Int64) -> Bool {
        elapsedMs >= rolloverCapMs || (elapsedMs >= rolloverMs && quietMs >= pauseMs)
    }

    /// Audio it can't measure counts as loud, so it never passes for a pause.
    /// An empty buffer counts as quiet: it adds no time, so it can't end one either.
    static func rms(_ buffer: AVAudioPCMBuffer) -> Float {
        guard buffer.frameLength > 0 else { return 0 }
        guard let samples = buffer.floatChannelData?[0] else { return 1 }
        var sum: Float = 0
        for i in 0..<Int(buffer.frameLength) {
            sum += samples[i] * samples[i]
        }
        return (sum / Float(buffer.frameLength)).squareRoot()
    }

    func finish(_ done: @escaping () -> Void) {
        lock.lock()
        current?.request.endAudio()
        current = nil
        if open == 0 {
            lock.unlock()
            done()
            return
        }
        finishing = done
        lock.unlock()
    }

    /// Called with `lock` held.
    private func openWindow(atMs: Int64) -> Window {
        let window = Window(startMs: atMs, vocabulary: vocabulary)
        open += 1
        drainingWindows.append(window)
        window.task = recognizer.recognitionTask(with: window.request) { [weak self, weak window] result, error in
            guard let self, let window else { return }
            self.handle(window: window, result: result, error: error)
        }
        current = window
        return window
    }

    private func handle(window: Window, result: SFSpeechRecognitionResult?, error: Error?) {
        if let result {
            let text = result.bestTranscription.formattedString
            let segments = result.bestTranscription.segments
            let timed = segments.last.flatMap { last -> (start: Int64, end: Int64)? in
                let end = last.timestamp + last.duration
                guard let first = segments.first, end > 0 else { return nil }
                return (window.startMs + Int64(first.timestamp * 1000), window.startMs + Int64(end * 1000))
            }
            lock.lock()
            let (ended, line) = window.span.line(
                text, openedMs: window.startMs, heardMs: window.lastMs, timedMs: timed)
            lock.unlock()
            if let ended {
                sink?.recognized(
                    text: ended.text, isFinal: true, startMs: ended.startMs, endMs: ended.endMs, preview: false)
            }
            sink?.recognized(
                text: text, isFinal: result.isFinal, startMs: line.startMs, endMs: line.endMs, preview: false)
        }
        if let error, !Self.isBenign(error) {
            sink?.engineFailed(error.localizedDescription)
        }
        if result?.isFinal == true || error != nil {
            settle(window)
        }
    }

    private func settle(_ window: Window) {
        lock.lock()
        guard !window.settled else {
            lock.unlock()
            return
        }
        window.settled = true
        if current === window { current = nil }
        drainingWindows.removeAll { $0 === window }
        open -= 1
        let done = open == 0 ? finishing : nil
        if done != nil { finishing = nil }
        lock.unlock()
        done?()
    }

    /// "No speech detected" and cancellation end a window without anything wrong.
    static func isBenign(_ error: Error) -> Bool {
        let ns = error as NSError
        return ns.domain == "kAFAssistantErrorDomain" && [203, 216, 1110].contains(ns.code)
            || ns.domain == NSCocoaErrorDomain && ns.code == NSUserCancelledError
    }
}

#if compiler(>=6.2)
    /// Apple's on-device speech models for SpeechAnalyzer. A model on disk is
    /// only usable once the app has reserved its language, so Eavesy reserves
    /// it itself and fetches what is missing: nobody installs anything by hand.
    @available(macOS 26.0, *)
    enum SpeechModels {
        enum State: String { case installed, downloading, unsupported }

        static func prepare(_ transcribers: [any SpeechModule], locale: Locale, wait: Bool) async -> State {
            await reserve(locale)
            switch await AssetInventory.status(forModules: transcribers) {
            case .installed:
                return .installed
            case .unsupported:
                return .unsupported
            default:
                let install = installing(transcribers, locale: locale)
                guard wait else { return .downloading }
                await install.value
                return await AssetInventory.status(forModules: transcribers) == .installed ? .installed : .downloading
            }
        }

        private static let lock = NSLock()
        nonisolated(unsafe) private static var inFlight: [String: Task<Void, Never>] = [:]

        /// One download per language and model at a time, however many recordings ask.
        private static func installing(_ transcribers: [any SpeechModule], locale: Locale) -> Task<Void, Never> {
            let key = ([locale.identifier(.bcp47)] + transcribers.map { "\(type(of: $0))" }).joined(separator: " ")
            lock.lock()
            defer { lock.unlock() }
            if let running = inFlight[key] { return running }
            let task = Task.detached {
                do {
                    try await AssetInventory.assetInstallationRequest(supporting: transcribers)?.downloadAndInstall()
                } catch {
                    EventEmitter.warning("speech model for \(locale.identifier) did not install: \(error.localizedDescription)")
                }
                lock.withLock { inFlight[key] = nil }
            }
            inFlight[key] = task
            return task
        }

        /// Reserves `locale`, letting go of the oldest other reservation when
        /// the system's limit is reached.
        private static func reserve(_ locale: Locale) async {
            let reserved = await AssetInventory.reservedLocales
            if reserved.contains(where: { $0.identifier(.bcp47) == locale.identifier(.bcp47) }) { return }
            if reserved.count >= AssetInventory.maximumReservedLocales, let oldest = reserved.first {
                _ = await AssetInventory.release(reservedLocale: oldest)
            }
            do {
                _ = try await AssetInventory.reserve(locale: locale)
            } catch {
                EventEmitter.warning("speech model for \(locale.identifier) not reserved: \(error.localizedDescription)")
            }
        }
    }

    /// macOS 26 SpeechAnalyzer + SpeechTranscriber: on-device, volatile results
    /// within a few seconds, finals as it settles phrases. Times come back on
    /// the recording clock, shifted by where the first buffer started.
    ///
    /// Two analyzers hear the same audio. The accurate one gives every final;
    /// it reports in steps of about four seconds, so the first words would
    /// show four seconds late. The preview one uses `.fastResults`, which
    /// reports every second but drops and garbles words, so it only fills in
    /// the HUD past what the accurate one has heard (see `LiveDraft`). They
    /// can't share one analyzer: modules in one analyzer all get the same
    /// results, in whichever mode it picks, which made the finals fast-mode
    /// text in some runs. Two analyzers in one process still nudge each
    /// other: with the preview running, the accurate one sometimes settles a
    /// phrase differently (joins two sentences, spells a rare name another
    /// way), though its finals are never the preview's text. The preview is
    /// best effort: if it fails or falls behind, captions carry on with the
    /// accurate one alone.
    ///
    /// A dictation with custom words runs a third, DictationTranscriber, in
    /// an analyzer of its own: it only spells those words in the accurate
    /// finals (see `Speller`), re-sending a final under its start when it
    /// hears one after the final went out. It is best effort too.
    @available(macOS 26.0, *)
    final class AnalyzerEngine: SpeechEngine {
        let name = "speech-analyzer"
        private let transcriber: SpeechTranscriber
        /// Nil when the setting for faster live words is off.
        private let previewer: SpeechTranscriber?
        /// Nil unless a dictation with custom words, with its model on this Mac.
        private let speller: DictationTranscriber?
        private let vocabulary: [String]
        private let format: AVAudioFormat
        private var analyzer: SpeechAnalyzer?
        private var previewAnalyzer: SpeechAnalyzer?
        private var spellAnalyzer: SpeechAnalyzer?
        private var spellResults: Task<Void, Never>?
        private var converter: AVAudioConverter?
        private let input: AsyncStream<AnalyzerInput>
        private let feed: AsyncStream<AnalyzerInput>.Continuation
        private let previewInput: AsyncStream<AnalyzerInput>
        private let spellInput: AsyncStream<AnalyzerInput>
        private var results: Task<Void, Never>?
        private var running: Task<Void, Never>?
        private let relay: DraftRelay

        /// The accurate transcriber and the preview one, for `locale`. Both
        /// use the same model, so preparing either covers it.
        static func transcribers(locale: Locale) -> [SpeechTranscriber] {
            [
                SpeechTranscriber(
                    locale: locale,
                    transcriptionOptions: [],
                    // No `.fastResults`: it drops and garbles words to show them a
                    // few seconds sooner, and these finals are what dictation pastes.
                    reportingOptions: [.volatileResults],
                    attributeOptions: [.audioTimeRange]),
                SpeechTranscriber(
                    locale: locale,
                    transcriptionOptions: [],
                    reportingOptions: [.volatileResults, .fastResults],
                    attributeOptions: [.audioTimeRange]),
            ]
        }

        static func make(
            locale: Locale, vocabulary: [String], preview: Bool, spell: Bool = false
        ) async -> Result<SpeechEngine, CaptionUnavailable> {
            guard SpeechTranscriber.isAvailable else {
                return .failure(CaptionUnavailable(reason: "transcriber unavailable on this Mac"))
            }
            guard let supported = await SpeechTranscriber.supportedLocale(equivalentTo: locale) else {
                return .failure(CaptionUnavailable(reason: "locale \(locale.identifier) unsupported"))
            }
            let transcribers = Array(Self.transcribers(locale: supported).prefix(preview ? 2 : 1))
            switch await SpeechModels.prepare(transcribers, locale: supported, wait: false) {
            case .installed:
                break
            case .unsupported:
                return .failure(CaptionUnavailable(reason: "no model for \(supported.identifier)"))
            case .downloading:
                // This recording falls back; the download carries on for next time.
                return .failure(CaptionUnavailable(reason: "model for \(supported.identifier) downloading"))
            }
            var speller = spell && !vocabulary.isEmpty ? await Self.speller(locale: supported) : nil
            var format = await SpeechAnalyzer.bestAvailableAudioFormat(
                compatibleWith: transcribers + [speller].compactMap { $0 })
            if format == nil, speller != nil {
                speller = nil
                format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: transcribers)
            }
            guard let format else {
                return .failure(CaptionUnavailable(reason: "no compatible audio format"))
            }
            return .success(
                AnalyzerEngine(
                    transcriber: transcribers[0], previewer: transcribers.dropFirst().first, speller: speller,
                    vocabulary: vocabulary, spell: spell, format: format))
        }

        /// The transcriber that hears custom words, once its model is on this
        /// Mac; the first dictation that asks starts the download.
        static func speller(locale: Locale, wait: Bool = false) async -> DictationTranscriber? {
            guard let supported = await DictationTranscriber.supportedLocale(equivalentTo: locale) else { return nil }
            let speller = DictationTranscriber(
                locale: supported, contentHints: [], transcriptionOptions: [.punctuation], reportingOptions: [],
                attributeOptions: [.audioTimeRange])
            guard await SpeechModels.prepare([speller], locale: supported, wait: wait) == .installed else { return nil }
            return speller
        }

        private init(
            transcriber: SpeechTranscriber, previewer: SpeechTranscriber?, speller: DictationTranscriber?,
            vocabulary: [String], spell: Bool, format: AVAudioFormat
        ) {
            self.transcriber = transcriber
            self.previewer = previewer
            self.speller = speller
            self.vocabulary = vocabulary
            self.format = format
            (input, feed) = AsyncStream.makeStream(of: AnalyzerInput.self, bufferingPolicy: .bufferingNewest(500))
            let (previewInput, previewFeed) = AsyncStream.makeStream(
                of: AnalyzerInput.self, bufferingPolicy: .bufferingNewest(500))
            self.previewInput = previewInput
            let (spellInput, spellFeed) = AsyncStream.makeStream(
                of: AnalyzerInput.self, bufferingPolicy: .bufferingNewest(500))
            self.spellInput = spellInput
            relay = DraftRelay(
                previewFeed: previewFeed, spellFeed: speller == nil ? nil : spellFeed,
                // A dictation spells its words even when the custom-word
                // transcriber isn't here: then only from the accurate words.
                speller: Speller(vocabulary: spell ? vocabulary : []))
            if speller == nil { spellFeed.finish() }
        }

        func start(sink: CaptionSink) throws {
            relay.sink = sink
            let analyzer = SpeechAnalyzer(modules: [transcriber])
            self.analyzer = analyzer
            converter = AVAudioConverter(from: AudioRecorder.mixFormat, to: format)
            let relay = self.relay
            let transcriber = self.transcriber
            results = Task {
                do {
                    for try await result in transcriber.results {
                        relay.accurate(relay.heard(result.text, range: result.range, isFinal: result.isFinal))
                    }
                } catch {
                    relay.sink?.engineFailed(error.localizedDescription)
                }
            }
            let input = self.input
            let vocabulary = self.vocabulary
            let startPreview = preview()
            let startSpelling = spelling()
            running = Task {
                do {
                    try await Self.apply(vocabulary, to: analyzer)
                    try await analyzer.start(inputSequence: input)
                } catch {
                    relay.sink?.engineFailed(error.localizedDescription)
                    return
                }
                await startPreview()
                await startSpelling()
            }
        }

        /// The preview analyzer, beside the accurate one; what it returns
        /// starts it, once the accurate one has. Its failures only end the
        /// preview.
        private func preview() -> () async -> Void {
            guard let previewer else {
                relay.endPreview(nil)
                return {}
            }
            let analyzer = SpeechAnalyzer(modules: [previewer])
            previewAnalyzer = analyzer
            let relay = self.relay
            Task {
                do {
                    for try await result in previewer.results {
                        let heard = relay.heard(result.text, range: result.range, isFinal: result.isFinal)
                        relay.update { $0.fast(heard) }
                    }
                } catch {
                    relay.endPreview("live preview failed: \(error.localizedDescription)")
                }
            }
            let input = previewInput
            let vocabulary = self.vocabulary
            return {
                do {
                    try await Self.apply(vocabulary, to: analyzer)
                    try await analyzer.start(inputSequence: input)
                } catch {
                    relay.endPreview("live preview did not start: \(error.localizedDescription)")
                }
            }
        }

        /// The custom-word analyzer, beside the accurate one, started like
        /// `preview`. Its failures only end the spelling.
        private func spelling() -> () async -> Void {
            guard let speller else { return {} }
            let analyzer = SpeechAnalyzer(modules: [speller])
            spellAnalyzer = analyzer
            let relay = self.relay
            spellResults = Task {
                do {
                    for try await result in speller.results where result.isFinal {
                        relay.spelled(relay.heard(result.text, range: result.range, isFinal: true).words)
                    }
                } catch {
                    relay.endSpelling("spelling custom words failed: \(error.localizedDescription)")
                }
            }
            let input = spellInput
            let vocabulary = self.vocabulary
            return {
                do {
                    try await Self.apply(vocabulary, to: analyzer)
                    try await analyzer.start(inputSequence: input)
                } catch {
                    relay.endSpelling("spelling custom words did not start: \(error.localizedDescription)")
                }
            }
        }

        private static func apply(_ vocabulary: [String], to analyzer: SpeechAnalyzer) async throws {
            guard !vocabulary.isEmpty else { return }
            let context = AnalysisContext()
            context.contextualStrings[.general] = vocabulary
            do {
                try await analyzer.setContext(context)
            } catch {
                EventEmitter.warning("custom words not applied: \(error.localizedDescription)")
            }
        }

        func append(_ buffer: AVAudioPCMBuffer, atMs: Int64) throws {
            guard let converted = convert(buffer) else {
                relay.sink?.audioDropped(1)
                return
            }
            relay.noteStart(atMs)
            // A recognizer that falls behind loses the oldest audio here: say
            // so, or its text looks whole while missing what was said first.
            if case .dropped = feed.yield(AnalyzerInput(buffer: converted)) {
                relay.sink?.audioDropped(1)
            }
            relay.preview(converted)
            relay.spell(converted)
        }

        func finish(_ done: @escaping () -> Void) {
            // What is pasted at Stop must be the accurate text alone.
            relay.endPreview(nil)
            feed.finish()
            relay.endSpellFeed()
            let analyzer = self.analyzer
            let previewAnalyzer = self.previewAnalyzer
            let spellAnalyzer = self.spellAnalyzer
            let running = self.running
            let results = self.results
            let spellResults = self.spellResults
            let relay = self.relay
            Task {
                await previewAnalyzer?.cancelAndFinishNow()
            }
            Task {
                await running?.value
                let spelled = Task {
                    try? await spellAnalyzer?.finalizeAndFinishThroughEndOfInput()
                    await spellResults?.value
                }
                try? await analyzer?.finalizeAndFinishThroughEndOfInput()
                await results?.value
                // The paste waits on this, so the custom words get a moment
                // past the accurate text and no more.
                let late = Task {
                    try? await Task.sleep(for: Self.spellGrace)
                    await spellAnalyzer?.cancelAndFinishNow()
                }
                await spelled.value
                late.cancel()
                relay.drain()
                done()
            }
        }

        /// How long Stop waits for custom words once the accurate text is in.
        static let spellGrace: Duration = .milliseconds(800)

        private func convert(_ buffer: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
            if buffer.format == format { return buffer }
            guard let converter else { return nil }
            let ratio = format.sampleRate / buffer.format.sampleRate
            let capacity = AVAudioFrameCount(Double(buffer.frameLength) * ratio + 1)
            guard let out = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: capacity) else { return nil }
            var fed = false
            var error: NSError?
            let status = converter.convert(to: out, error: &error) { _, status in
                if fed {
                    status.pointee = .noDataNow
                    return nil
                }
                fed = true
                status.pointee = .haveData
                return buffer
            }
            guard status != .error, error == nil else { return nil }
            return out
        }
    }

    /// What both analyzers' result tasks share, kept apart from the engine so
    /// a replaced engine's last finals still arrive: the sink, the clock
    /// offset, the preview's feed and the `LiveDraft` merging the two.
    ///
    /// Results are merged and sent on a queue of its own, so neither result
    /// loop ever waits on the other's work.
    @available(macOS 26.0, *)
    private final class DraftRelay: @unchecked Sendable {
        weak var sink: CaptionSink?
        private let lock = NSLock()
        private let queue = DispatchQueue(label: "com.eavesy.swiftaudio.captions.draft")
        /// Only touched on `queue`.
        private var draft = LiveDraft()
        private var previewFeed: AsyncStream<AnalyzerInput>.Continuation?
        private var spellFeed: AsyncStream<AnalyzerInput>.Continuation?
        /// Only touched on `queue`.
        private var speller: Speller
        /// Accurate finals as heard, and as last sent, for spelling again
        /// when custom words arrive after them. Only touched on `queue`.
        private var finals: [(heard: Heard, sent: String)] = []
        static let maxFinals = 100
        /// Where on the recording clock the first buffer fed in starts. The
        /// analyzers are fed contiguous audio without timestamps (stamped input
        /// fails as soon as a converted buffer's length rounds past the next
        /// stamp) and their times are shifted by this.
        private var offsetMs: Int64?

        init(
            previewFeed: AsyncStream<AnalyzerInput>.Continuation,
            spellFeed: AsyncStream<AnalyzerInput>.Continuation?, speller: Speller
        ) {
            self.previewFeed = previewFeed
            self.spellFeed = spellFeed
            self.speller = speller
        }

        func noteStart(_ atMs: Int64) {
            lock.withLock {
                if offsetMs == nil { offsetMs = atMs }
            }
        }

        /// The preview gets the same audio. Its losses are not counted:
        /// nothing it hears is kept. One that loses audio would misplace its
        /// words, so the preview ends there.
        func preview(_ buffer: AVAudioPCMBuffer) {
            let feed = lock.withLock { previewFeed }
            if case .dropped = feed?.yield(AnalyzerInput(buffer: buffer)) {
                endPreview("live preview fell behind")
            }
        }

        /// The custom-word transcriber gets the same audio. One that loses
        /// audio would misplace its words, so spelling ends there.
        func spell(_ buffer: AVAudioPCMBuffer) {
            let feed = lock.withLock { spellFeed }
            if case .dropped = feed?.yield(AnalyzerInput(buffer: buffer)) {
                endSpelling("spelling custom words fell behind")
            }
        }

        /// No more audio for the custom-word transcriber; what it heard still counts.
        func endSpellFeed() {
            let feed = lock.withLock {
                let feed = spellFeed
                spellFeed = nil
                return feed
            }
            feed?.finish()
        }

        /// Spelling stops: finals already spelled stay as sent.
        func endSpelling(_ reason: String) {
            let wasFed = lock.withLock { spellFeed != nil }
            endSpellFeed()
            if wasFed { FileHandle.standardError.write(Data("\(reason)\n".utf8)) }
        }

        /// An accurate result, with custom words spelled in a final.
        func accurate(_ heard: Heard) {
            queue.async { [self] in
                guard heard.isFinal, !speller.isEmpty else {
                    send(draft.accurate(heard))
                    return
                }
                let spelled = speller.spell(heard)
                finals.append((heard, spelled.text))
                if finals.count > Self.maxFinals { finals.removeFirst(finals.count - Self.maxFinals) }
                send(draft.accurate(spelled))
            }
        }

        /// Custom-word finals: accurate finals they fall in are spelled again
        /// and re-sent under the same start when that changes them.
        func spelled(_ words: [HeardWord]) {
            guard !words.isEmpty else { return }
            queue.async { [self] in
                speller.hear(words)
                let from = words[0].startMs
                let to = words[words.count - 1].endMs
                for index in finals.indices where finals[index].heard.endMs > from && finals[index].heard.startMs < to {
                    let final = speller.spell(finals[index].heard)
                    guard final.text != finals[index].sent else { continue }
                    finals[index].sent = final.text
                    send([
                        DraftCaption(
                            text: final.text, isFinal: true, startMs: final.startMs, endMs: final.endMs, preview: false)
                    ])
                }
            }
        }

        /// Back to the accurate text alone; `reason` is why, when it failed.
        func endPreview(_ reason: String?) {
            let feed = lock.withLock {
                let feed = previewFeed
                previewFeed = nil
                return feed
            }
            feed?.finish()
            if let reason, feed != nil { FileHandle.standardError.write(Data("\(reason)\n".utf8)) }
            update { $0.stopPreview() }
        }

        /// Sends what changed, in order: results from the two analyzers
        /// arrive on separate tasks.
        func update(_ change: @escaping (inout LiveDraft) -> [DraftCaption]) {
            queue.async { [self] in send(change(&draft)) }
        }

        /// Only on `queue`.
        private func send(_ captions: [DraftCaption]) {
            for caption in captions {
                sink?.recognized(
                    text: caption.text, isFinal: caption.isFinal, startMs: caption.startMs, endMs: caption.endMs,
                    preview: caption.preview)
            }
        }

        /// Returns once everything already received has been sent.
        func drain() {
            queue.sync {}
        }

        func heard(_ result: AttributedString, range: CMTimeRange, isFinal: Bool) -> Heard {
            let offset = lock.withLock { offsetMs ?? 0 }
            func ms(_ time: CMTime) -> Int64 {
                offset + (time.seconds.isFinite ? Int64(time.seconds * 1000) : 0)
            }
            var words: [HeardWord] = []
            if isFinal {
                // Untimed runs (spacing, punctuation) go with the next timed word.
                var pending = ""
                for run in result.runs {
                    let text = String(result[run.range].characters)
                    guard let timed = run.audioTimeRange else {
                        pending += text
                        continue
                    }
                    words.append(HeardWord(text: pending + text, startMs: ms(timed.start), endMs: ms(timed.end)))
                    pending = ""
                }
                if !pending.isEmpty, let last = words.popLast() {
                    words.append(HeardWord(text: last.text + pending, startMs: last.startMs, endMs: last.endMs))
                }
            }
            return Heard(
                text: String(result.characters), isFinal: isFinal,
                startMs: ms(range.start), endMs: ms(range.end), words: words)
        }
    }
#endif
