import SwiftUI
import WebKit

extension DoWorkflow {
    var browserOnly: Bool {
        guard case .visit? = steps.first else { return false }
        return steps.allSatisfy {
            switch $0 {
            case .visit, .click, .fill: return true
            default: return false
            }
        }
    }
}

// Pause only at a safe boundary. A dispatched input must settle exactly once,
// even if the user asks to take over while WebKit is processing it.
@MainActor final class WorkspaceGate {
    enum Phase: Equatable {
        case running, pausing, paused, manual, review(String), finished(String)
    }
    private(set) var phase = Phase.running {
        didSet { changed?() }
    }
    var changed: (() -> Void)?
    var completed: Bool {
        if case .finished = phase { return true }
        return false
    }
    private var pending: String?
    var interactive: Bool { phase == .manual || completed }
    func restart() {
        if completed { phase = .running }
    }
    func pause() {
        switch phase {
        case .running:
            phase = .pausing
        case .review: phase = .paused
        default: break
        }
    }
    func takeOver() {
        if phase == .paused { phase = .manual }
    }
    func resume() {
        guard phase == .paused || phase == .manual else { return }
        phase = pending.map(Phase.review) ?? .running
    }
    func approve() {
        guard case .review = phase else { return }
        phase = .running
    }
    func finish(_ result: String) {
        pending = nil
        phase = .finished(result)
    }
    func checkpoint(review: String? = nil) async throws {
        try Task.checkCancellation()
        pending = review
        if phase == .pausing { phase = .paused }
        if phase == .running, let review { phase = .review(review) }
        while phase != .running {
            if completed { throw CancellationError() }
            if phase == .pausing { phase = .paused }
            try await Task.sleep(for: .milliseconds(150))
        }
        pending = nil
        try Task.checkCancellation()
    }
}

@MainActor final class BrowserJob: ObservableObject, Identifiable {
    let id: UUID
    let proposal: BrowserProposal?
    @Published var shared: String?
    var succeeded = false
    let runner = Controller()
    let browser: DoBrowser
    let gate = WorkspaceGate()
    let profile: String
    @Published var observation: AgentPage?
    @Published var sharing = false
    var sharedHost: String?
    @Published var question: String?
    var agentPaused = false
    var total: Int
    @Published var step = 0
    @Published var summary = ""
    var onChange: (() -> Void)?

    init(_ plan: DoWorkflow, profile: String, proposal: BrowserProposal? = nil, shareHost: String? = nil) throws {
        self.proposal = proposal
        if proposal?.assistant == false, profile == "Private", let shareHost {
            sharedHost = shareHost
            sharing = true
        }
        id = proposal?.id ?? UUID()
        guard plan.browserOnly else { throw DoError("Background tasks can only use websites. Choose Foreground for Mac apps.") }
        self.profile = profile
        total = plan.steps.count
        var store = WKWebsiteDataStore.nonPersistent()
        if profile != "Private" {
            guard #available(macOS 14, *) else { throw DoError("Saved profiles require macOS 14.") }
            let key = "Do.browser." + profile
            let uuid = UserDefaults.standard.string(forKey: key).flatMap(UUID.init(uuidString:)) ?? UUID()
            UserDefaults.standard.set(uuid.uuidString, forKey: key)
            store = WKWebsiteDataStore(forIdentifier: uuid)
        }
        browser = DoBrowser(workspace: gate, store: store)
        gate.changed = { [weak self] in
            self?.objectWillChange.send()
            self?.onChange?()
        }
        runner.agentProposed = proposal != nil
        runner.progress = { [weak self] number, description in
            self?.step = number
            self?.summary = description
            self?.onChange?()
        }
        runner.job = Task { [weak self] in
            guard let self else { return }
            defer { runner.job = nil }
            do {
                let result = try await runner.execute(plan, browser: browser)
                succeeded = true
                await snapshot()
                gate.finish(result)
            } catch {
                gate.finish(runner.cancelled ? "Stopped. Check the page before retrying." : error.localizedDescription)
            }
        }
    }

    func stop() {
        question = nil
        runner.cancel()
        browser.view.stopLoading()
        browser.panel.orderOut(nil)
    }

    func watch() {
        NSApp.activate(ignoringOtherApps: true)
        browser.panel.makeKeyAndOrderFront(nil)
    }

    func resume() {
        browser.panel.orderOut(nil)
        browser.panel.makeFirstResponder(nil)
        agentPaused = false
        gate.resume()
    }
}

struct JobRow: View {
    @ObservedObject var job: BrowserJob
    let dismiss: () -> Void
    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(job.proposal == nil ? job.profile : "Agent · " + String(job.id.uuidString.prefix(8))).bold()
                Text(job.summary).lineLimit(1)
                Spacer()
                Text("\(job.step) / \(job.total)").monospacedDigit()
            }
            HStack {
                Button("Watch") { job.watch() }
                switch job.gate.phase {
                case .running: Button("Pause") { job.gate.pause() }
                case .pausing: Text("Pausing after this action…")
                case .paused:
                    Button("Take over") { job.gate.takeOver(); job.watch() }
                    Button("Resume") { job.resume() }
                case .manual:
                    Button("Show browser") { job.watch() }
                    Button("Hand back") { job.resume() }
                case .review:

                    Button("Approve once") { job.gate.approve() }
                    Button("Pause") { job.gate.pause() }
                case .finished:
                    Button("Dismiss") { dismiss() }
                }
                Spacer()
                if !job.gate.completed {
                    Button("Stop", role: .destructive) { job.stop() }
                }
            }
            if let prompt = job.question {
                Text("Local agent requests help").bold()
                Text(verbatim: prompt)
                Button("Acknowledge") { job.question = nil; job.onChange?() }
            }
            if job.sharing {
                HStack {
                    Text("Sharing page text and controls on " + (job.sharedHost ?? "")).font(.caption)
                    Button("Stop sharing") {
                        job.sharing = false
                        job.observation = nil
                        job.shared = nil
                        if !job.gate.completed { job.stop() }
                        job.onChange?()
                    }
                }
            } else if job.proposal?.assistant == false && job.gate.completed && job.succeeded && !job.runner.cancelled {
                ShareRow(job: job)
            }
            switch job.gate.phase {
            case .review(let action): Text(action).foregroundStyle(.orange).textSelection(.enabled)
            case .finished(let result): Text(result).textSelection(.enabled)
            default: EmptyView()
            }
        }.padding(10).background(.quaternary, in: RoundedRectangle(cornerRadius: 10))
    }
}

// A preview cannot send clicks or keystrokes to a page. The actual WebKit
// view is interactive only during explicit takeover or after completion.
@MainActor final class WorkspaceContent: NSView {
    let gate: WorkspaceGate
    init(browser: WKWebView, gate: WorkspaceGate) {
        self.gate = gate
        super.init(frame: NSRect(x: 0, y: 0, width: 900, height: 590))
        browser.frame = bounds
        browser.autoresizingMask = [.width, .height]
        addSubview(browser)
    }
    required init?(coder: NSCoder) { fatalError() }
    override func hitTest(_ point: NSPoint) -> NSView? {
        gate.interactive ? super.hitTest(point) : self
    }
}

// Block keyboard input, shortcuts and the responder chain in watch mode too.
@MainActor final class BrowserWindow: NSWindow {
    var gate: WorkspaceGate?
    override var canBecomeKey: Bool { gate?.interactive ?? super.canBecomeKey }
    override func sendEvent(_ event: NSEvent) {
        if let gate, !gate.interactive {
            switch event.type {
            case .keyDown, .keyUp, .flagsChanged, .scrollWheel: return
            default: break
            }
        }
        super.sendEvent(event)
    }
}
