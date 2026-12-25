import AppKit
import SwiftUI

/// Agent proposals appear separately and cannot run without local review.
@MainActor final class DoWindow: NSObject, ObservableObject, NSWindowDelegate {
    @Published var command = ""
    @Published var listening = false
    @Published var message = ""
    let voice = Voice()
    let virtualMac = VirtualMac()
    @Published var guests = GuestInbox()
    private(set) var guestAgent = false
    @Published private(set) var guestDone = false
    var isGuest = false
    let browser = DoBrowser()
    @Published var background = true
    @Published var profile = "Private"
    @Published var jobs: [BrowserJob] = []
    @Published var proposals: [BrowserProposal] = []
    @Published var macTasks: [MacTask] = []
    var idleWatch: Task<Void, Never>?
    private lazy var macPrompt = MacPrompt()
    var waiters: [UUID: BridgeRequest] = [:]
    var closedJobs = ClosedJobs()
    private var status: NSStatusItem?

    @objc func openJobs() { show() }

    func updateStatus() {
        flushChanges()
        // One with its arrow up says it there, beside what you're to do.
        let asking = macTasks.first { $0.needsYou && !$0.showsTheWay }
        // Only while you're in the Do window does it show this itself: open
        // behind another app, nobody would see it.
        macPrompt.show(panel.isKeyWindow ? nil : asking ?? macTasks.last { !$0.showsTheWay })
        if macTasks.isEmpty && jobs.isEmpty && proposals.isEmpty && guests.pending.isEmpty && guests.active == nil {
            if let status { NSStatusBar.system.removeStatusItem(status) }
            status = nil
            return
        }
        if status == nil {
            status = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
            status?.button?.target = self
            status?.button?.action = #selector(openJobs)
        }
        let active = jobs.filter { !$0.gate.completed }
        let count = active.count + (guests.active == nil ? 0 : 1)
        let using = macTasks.first { !$0.needsYou }.map { "Using " + $0.name }
        let review = macTasks.contains { $0.needsYou } || jobs.contains { $0.question != nil } || !guests.pending.isEmpty || guests.phase == .awaitingGuest || !proposals.isEmpty || active.contains { if case .review = $0.gate.phase { return true }; return false }
        status?.button?.title = review ? "Do • Review" : using ?? (count == 0 ? "Do ✓" : "Do · " + String(count))
        let apps: [String] = macTasks.map { ($0.isEavesy ? "Eavesy · " : "Agent · ") + $0.name + " · " + $0.goal }
        let browsers: [String] = jobs.map { $0.profile + " · " + $0.summary }
        let guest: [String] = guests.active == nil ? [] : [virtualMac.status]
        status?.button?.toolTip = (apps + browsers + guest).joined(separator: "\n")
    }

    func start(_ plan: DoWorkflow, proposal: BrowserProposal? = nil, agentProfile: String = "Private", shareHost: String? = nil) throws {
        guard controller == nil, !planning, !listening else { throw DoError("Finish the current request first.") }
        let profile = proposal == nil ? self.profile : agentProfile
        guard jobs.count < 4 else { throw DoError("Dismiss a finished task to make room. Up to four workspaces can stay open.") }
        guard profile == "Private" || !jobs.contains(where: { $0.profile == profile }) else {
            throw DoError("That profile is already open. Dismiss its previous task or choose a different profile.")
        }
        let job = try BrowserJob(plan, profile: profile, proposal: proposal, shareHost: shareHost)
        job.onChange = { [weak self] in self?.updateStatus() }
        if let proposal { proposals.removeAll { $0.id == proposal.id } }
        jobs.insert(job, at: 0)
        updateStatus()
        message = ""
        panel.orderOut(nil)
        if !jobs.contains(where: { $0.browser.panel.isVisible }) { NSApp.hide(nil) }
    }

    func dismiss(_ job: BrowserJob) {
        if job.proposal != nil { recordClosed(job.id, "dismissed") }
        job.browser.panel.close()
        jobs.removeAll { $0 === job }
        updateStatus()
    }
    @Published var planning = false
    @Published var original = ""
    var planningJob: Task<Void, Never>?
    let panel: NSPanel = PersonPanel(contentRect: NSRect(x: 0, y: 0, width: 610, height: 610),
                        styleMask: [.titled, .closable], backing: .buffered, defer: false)
    var controller: Controller?

    static func run(showInitially: Bool, draft: String? = nil, agent: Bool = false) -> Never {
        signal(SIGPIPE, SIG_IGN)
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        let owner = DoWindow()
        if let draft {
            owner.command = draft
            owner.isGuest = true
            owner.guestAgent = agent
            owner.background = false
            owner.message = agent ? "" : "Virtual Mac draft. Review the steps before running here."
        }
        owner.panel.delegate = owner
        owner.panel.title = "Eavesy Do"
        owner.panel.isReleasedWhenClosed = false
        owner.panel.hidesOnDeactivate = false
        owner.panel.level = .normal
        if agent {
            owner.panel.title = "Eavesy Do · Virtual Mac"
            owner.panel.contentView = NSHostingView(rootView: GuestReview(owner: owner))
        } else {
            owner.panel.contentView = NSHostingView(rootView: DoView(owner: owner))
        }
        owner.panel.center()
        let edit = NSMenu(title: "Edit")
        for (key, action) in [("x","cut:"), ("c","copy:"), ("v","paste:"), ("a","selectAll:")] {
            edit.addItem(withTitle: action, action: NSSelectorFromString(action), keyEquivalent: key)
        }
        let menu = NSMenu()
        menu.addItem(withTitle: "Eavesy", action: nil, keyEquivalent: "").submenu = NSMenu()
        menu.addItem(withTitle: "Edit", action: nil, keyEquivalent: "").submenu = edit
        app.mainMenu = menu
        DispatchQueue.global().async {
            while let line = readLine() {
                // Selecting Do again stops an active run or raises the idle panel.
                DispatchQueue.main.async {
                    if agent {
                        if line == "cancel-draft" { owner.cancelGuestDraft() }
                    } else if line == "show" { owner.show() }
                    else { owner.receive(line) }
                }
            }
            // Parent exited. Never leave an unattended controller behind.
            Task { @MainActor in
                owner.controller?.cancel()
                for job in owner.jobs where !job.gate.completed { job.stop() }
                for task in owner.macTasks { task.end("stopped") }
                await owner.virtualMac.shutdown()
                exit(0)
            }
        }
        if showInitially {
            DispatchQueue.main.async {
                owner.show()
                if draft != nil { print("draft-ready") }
            }
        }
        app.run()
        exit(0)
    }

    func show() {
        if let controller { controller.cancel(); return }
        NSApp.activate(ignoringOtherApps: true)
        panel.makeKeyAndOrderFront(nil)
        updateStatus()
    }

    func windowDidBecomeKey(_ notification: Notification) { updateStatus() }
    func windowDidResignKey(_ notification: Notification) { updateStatus() }

    func windowWillClose(_ notification: Notification) {
        voice.stop()
        listening = false
        planningJob?.cancel()
        planning = false
        if macTasks.isEmpty && jobs.isEmpty && proposals.isEmpty && guests.pending.isEmpty && guests.active == nil && !virtualMac.running { exit(0) }
        // The panel can still be the key window here. What waits for you moves to the prompt once it's gone.
        DispatchQueue.main.async { [weak self] in self?.updateStatus() }
    }

    func speak() {
        if listening { voice.stop(); listening = false; return }
        message = ""
        listening = true
        Task { [self] in
            guard listening else { return }
            await voice.start { [weak self] text, end in
                guard let self else { return }
                if let text { self.command = text }
                if let end {
                    self.voice.stop()
                    self.listening = false
                    self.message = end
                }
            }
        }
    }

    func plan() {
        if planning { planningJob?.cancel(); planning = false; return }
        guard !listening, controller == nil else { return }
        #if canImport(FoundationModels)
        if #available(macOS 26, *) {
            planning = true
            message = "Preparing a plan on this Mac…"
            let request = command
            planningJob = Task {
                defer { if !Task.isCancelled { planning = false } }
                do {
                    let steps = try await planRequest(request)
                    try Task.checkCancellation()
                    original = request
                    command = steps
                    message = "Review the proposed steps and website destinations before running."
                } catch {
                    if !Task.isCancelled { message = error.localizedDescription }
                }
            }
            return
        }
        #endif
        message = "Planning requires Apple Intelligence on macOS 26. Use the examples to run steps directly."
    }

    private func finishGuest(_ phase: GuestPhase) {
        guard guestAgent, !guestDone else { return }
        guestDone = true
        print("draft." + phase.rawValue)
    }

    private func cancelGuestDraft() {
        guard guestAgent, !guestDone else { return }
        if let controller { controller.cancel() }
        else {
            message = "The agent withdrew this draft."
            finishGuest(.stopped)
        }
    }

    func perform() {
        guard !guestDone, controller == nil, !listening, !planning else { return }
        do {
            let plan = try DoWorkflow.parse(command)
            if background && plan.browserOnly {
                try start(plan)
                return
            }
            guard !background else { throw DoError("This task uses Mac apps. Turn off Background browser to run it in the foreground.") }
            guard jobs.allSatisfy({ $0.gate.completed }) else { throw DoError("Finish or stop background tasks before controlling Mac apps.") }
            let runner = Controller()
            runner.agentProposed = guestAgent
            if guestAgent { print("draft.running") }
            controller = runner
            panel.orderOut(nil)
            runner.job = Task {
                do {
                    message = try await runner.execute(plan, browser: browser)
                    finishGuest(.finished)
                }
                catch {
                    message = runner.stage + " · " + (runner.cancelled ? "Stopped." : error.localizedDescription)
                    finishGuest(runner.cancelled ? .stopped : .failed)
                }
                controller = nil
                show()
            }
        } catch { message = error.localizedDescription; finishGuest(.failed) }
    }
}

private struct DoView: View {
    @ObservedObject var owner: DoWindow
    @FocusState var focus: Bool
    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("What should Eavesy do?").font(.title2.bold())
                Spacer()
                Button(owner.listening ? "Stop listening" : "Speak") { owner.speak() }.disabled(owner.planning)
            }
            TextEditor(text: $owner.command)
                .font(.system(size: 15)).focused($focus).disabled(owner.planning)
                .frame(height: 78).padding(6).background(.background, in: RoundedRectangle(cornerRadius: 8))
            HStack {
                if !owner.original.isEmpty {
                    Button("Restore request") { owner.command = owner.original; owner.original = ""; owner.message = "" }
                        .disabled(owner.planning || owner.listening)
                }
                Spacer()
                Button(owner.planning ? "Cancel" : "Plan") { owner.plan() }
                    .disabled(owner.listening || owner.command.isEmpty)
                Button("Run  ⌘↵") { owner.perform() }.buttonStyle(.borderedProminent)
                    .keyboardShortcut(.return, modifiers: .command)
                    .disabled(owner.planning || owner.listening || owner.command.isEmpty)
            }.controlSize(.large)
            HStack {
                Toggle("Background browser", isOn: $owner.background)
                if owner.background {
                    Picker("Profile", selection: $owner.profile) {
                        Text("Private").tag("Private")
                        if #available(macOS 14, *) {
                            Text("Work").tag("Work")
                            Text("Personal").tag("Personal")
                        }
                    }.frame(width: 205)
                }
            }
            Text(owner.background
                 ? "Web only. Open Do in the menu bar to watch, approve or stop. Work and Personal keep sign-ins on this Mac."
                 : "Foreground runs use your Mac. Press Esc to stop.")
                .font(.caption).foregroundStyle(.secondary)
            if !owner.isGuest {
                VirtualMacControls(vm: owner.virtualMac, draft: owner.command)
                    .disabled(owner.planning || owner.listening)
            }
            if !owner.message.isEmpty { Text(owner.message).lineLimit(3).textSelection(.enabled) }
            ScrollView {
                VStack(alignment: .leading, spacing: 10) {
                ForEach(owner.macTasks) { task in
                    MacTaskRow(task: task)
                }
                ForEach(owner.guests.pending) { draft in
                    GuestProposalRow(owner: owner, vm: owner.virtualMac, draft: draft)
                }
                ForEach(owner.proposals) { proposal in
                    ProposalRow(owner: owner, proposal: proposal)
                }
                ForEach(owner.jobs) { job in
                    JobRow(job: job) { owner.dismiss(job) }
                }
                Text("Try a sequence").font(.headline)
                ForEach(["Calculate 24 times 7 then write the result into TextEdit",
                         "In Calendar, click next month then click Today",
                         "Visit www.python.org then type asyncio into Search"], id: \.self) { sample in
                    Button(sample) { owner.background = sample.hasPrefix("Visit"); owner.command = sample; owner.original = ""; owner.message = ""; focus = true }
                        .buttonStyle(.link).disabled(owner.planning || owner.listening)
                }
                }.frame(maxWidth: .infinity, alignment: .leading)
            }
        }.padding(22).frame(width: 610, height: 610)
        .onAppear { focus = true }
        .onExitCommand { owner.panel.close() }
    }
}

private struct VirtualMacControls: View {
    @ObservedObject var vm: VirtualMac
    let draft: String
    @State private var confirm = false
    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                if vm.running {
                    Button("Open guest desktop") { vm.watch() }
                    Button("Stop virtual Mac") { confirm = true }
                        .confirmationDialog("Stop the virtual Mac? Save any guest work first.", isPresented: $confirm) {
                            Button("Stop virtual Mac", role: .destructive) { vm.stop() }
                        }
                } else {
                    Button("Send draft to virtual Mac") { vm.start(draft) }
                        .disabled(draft.isEmpty)
                    Text("Requires your own Tart guest named eavesy-workspace.").font(.caption)
                }
            }
            if !vm.status.isEmpty { Text(vm.status).font(.caption) }
        }
    }
}
