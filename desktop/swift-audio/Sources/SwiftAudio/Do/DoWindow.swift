import AppKit
import SwiftUI

/// Only the native menu opens this panel. No action, prompt or target is
/// accepted from command line arguments, web content or agent sessions.
@MainActor final class DoWindow: NSObject, ObservableObject, NSWindowDelegate {
    @Published var command = ""
    @Published var listening = false
    @Published var message = ""
    let voice = Voice()
    let browser = DoBrowser()
    @Published var planning = false
    @Published var original = ""
    var planningJob: Task<Void, Never>?
    let panel = NSPanel(contentRect: NSRect(x: 0, y: 0, width: 610, height: 420),
                        styleMask: [.titled, .closable], backing: .buffered, defer: false)
    var controller: Controller?

    static func run() -> Never {
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        let owner = DoWindow()
        owner.panel.delegate = owner
        owner.panel.title = "Eavesy Do"
        owner.panel.isReleasedWhenClosed = false
        owner.panel.hidesOnDeactivate = false
        owner.panel.level = .floating
        owner.panel.contentView = NSHostingView(rootView: DoView(owner: owner))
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
                guard line == "show" else { continue }
                DispatchQueue.main.async { owner.show() }
            }
            // Parent exited. Never leave an unattended controller behind.
            exit(0)
        }
        DispatchQueue.main.async { owner.show() }
        app.run()
        exit(0)
    }

    func show() {
        if let controller { controller.cancel(); return }
        NSApp.activate(ignoringOtherApps: true)
        panel.makeKeyAndOrderFront(nil)
    }

    func windowWillClose(_ notification: Notification) { exit(0) }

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

    func perform() {
        guard controller == nil, !listening, !planning else { return }
        do {
            let plan = try DoWorkflow.parse(command)
            let runner = Controller()
            controller = runner
            panel.orderOut(nil)
            runner.job = Task {
                do { message = try await runner.execute(plan, browser: browser) }
                catch { message = runner.stage + " · " + (runner.cancelled ? "Stopped." : error.localizedDescription) }
                controller = nil
                show()
            }
        } catch { message = error.localizedDescription }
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
            Text("Try a sequence").font(.headline)
            ForEach(["Calculate 24 times 7 then write the result into TextEdit",
                     "In Calendar, click next month then click Today",
                     "Visit www.python.org then type asyncio into Search"], id: \.self) { sample in
                Button(sample) { owner.command = sample; owner.original = ""; owner.message = ""; focus = true }
                    .buttonStyle(.link).disabled(owner.planning || owner.listening)
            }
            if !owner.message.isEmpty { Text(owner.message).lineLimit(3).textSelection(.enabled) }
            Spacer(minLength: 0)
            Text("Plan turns a request into editable steps. Run starts them. Websites use a separate session and may receive text as you type. Press Esc to stop.")
                .font(.caption).foregroundStyle(.secondary)
        }.padding(22).frame(width: 610, height: 420)
        .onAppear { focus = true }
        .onExitCommand { owner.panel.close() }
    }
}
