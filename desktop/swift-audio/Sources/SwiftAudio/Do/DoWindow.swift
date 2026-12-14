import AppKit
import SwiftUI

/// Only the native menu opens this panel. No action, prompt or target is
/// accepted from command line arguments, web content or agent sessions.
@MainActor final class DoWindow: NSObject, ObservableObject, NSWindowDelegate {
    @Published var command = ""
    @Published var listening = false
    @Published var message = ""
    let voice = Voice()
    let panel = NSPanel(contentRect: NSRect(x: 0, y: 0, width: 550, height: 295),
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
        Task {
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

    func perform() {
        guard controller == nil, !listening else { return }
        do {
            guard let plan = try Plan.parse(command) else {
                throw DoError("Start with Calculate or In [app name], followed by your request.")
            }
            let runner = Controller()
            controller = runner
            panel.orderOut(nil)
            runner.job = Task {
                do { message = try await runner.execute(plan) }
                catch { message = runner.cancelled ? "Stopped." : error.localizedDescription }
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
        VStack(alignment: .leading, spacing: 14) {
            Text("What should Eavesy do?").font(.title2.bold())
            HStack {
                TextField("In Calculator, click Show Sidebar", text: $owner.command)
                    .focused($focus).onSubmit { owner.perform() }
                Button(owner.listening ? "Stop listening" : "Speak") { owner.speak() }
                Button("Run") { owner.perform() }.buttonStyle(.borderedProminent)
                    .disabled(owner.listening || owner.command.isEmpty)
            }.controlSize(.large)
            ForEach(["Calculate 24 times 7", "In Calculator, click Show Sidebar", "In Calculator, click 2 then click Add then click 3 then click Equals"], id: \.self) { sample in
                Button(sample) { owner.command = sample; focus = true }.buttonStyle(.link)
            }
            if !owner.message.isEmpty { Text(owner.message).lineLimit(3).textSelection(.enabled) }
            Spacer(minLength: 0)
            Text("Calculator arithmetic runs automatically. Review each other click. Press Esc to stop.")
                .font(.caption).foregroundStyle(.secondary)
        }.padding(22).frame(width: 550, height: 295)
        .onAppear { focus = true }
        .onExitCommand { owner.panel.close() }
    }
}
