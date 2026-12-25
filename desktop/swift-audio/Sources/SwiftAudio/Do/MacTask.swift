import AppKit
import SwiftUI

private func attribute(_ node: AXUIElement, _ key: String) -> CFTypeRef? {
    var result: CFTypeRef?
    guard AXUIElementCopyAttributeValue(node, key as CFString, &result) == .success else { return nil }
    return result
}

private func string(_ node: AXUIElement, _ key: String) -> String {
    attribute(node, key) as? String ?? ""
}

private func element(_ node: AXUIElement, _ key: String) -> AXUIElement? {
    guard let value = attribute(node, key), CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
    return (value as! AXUIElement)
}

/// One app an agent asked for, from its request to the end. It works through
/// the app's accessibility tree, so your pointer and the app in front stay
/// where they are.
@MainActor final class MacTask: ObservableObject, Identifiable {
    enum State: Equatable {
        /// Waiting for you to say whether the agent gets this app.
        case proposed
        case opening, ready, working
        /// Waiting for you to say yes to one step.
        case review(String)
    }

    static let maxSteps = 100
    /// A task whose agent has gone quiet gives the app back.
    static let idleLimit: TimeInterval = 15 * 60

    let id: UUID
    let name: String
    let goal: String
    private let url: URL
    private let bundle: String
    @Published private(set) var state = State.proposed
    @Published private(set) var access: MacAccess?
    @Published private(set) var note = ""
    private(set) var window: MacWindow?
    private(set) var steps = 0
    private(set) var lastAsked = Date()
    private var nodes: [AXUIElement] = []
    private var source: AXUIElement?
    private var app: NSRunningApplication?
    private var wokeTree = false
    private var answer: Bool?
    private var work: Task<Void, Never>?
    /// Told about every change, and once with how it ended.
    var onChange: (() -> Void)?
    var onEnd: ((String) -> Void)?

    init(app wanted: String, goal: String, id: UUID) throws {
        let shown = MacPolicy.plain(goal, limit: 400)
        guard !shown.isEmpty, goal.unicodeScalars.count <= 400 else { throw DoError("Say what you need the app for, in up to 400 characters.") }
        guard let url = appURL(wanted) else { throw DoError("No app with that name in Applications. Use its installed name.") }
        let bundle = Bundle(url: url)?.bundleIdentifier
        if let refusal = MacPolicy.refusal(bundle: bundle) { throw DoError(refusal) }
        self.id = id
        self.goal = shown
        self.url = url
        self.bundle = bundle ?? ""
        name = url.deletingPathExtension().lastPathComponent
    }

    var needsYou: Bool {
        switch state {
        case .proposed, .review: return true
        default: return false
        }
    }

    var status: String {
        switch state {
        case .proposed, .review: return "awaiting_user"
        case .opening: return "opening"
        case .ready: return "ready"
        case .working: return "working"
        }
    }

    // MARK: What you decide

    func allow(_ access: MacAccess) {
        guard state == .proposed else { return }
        guard AXIsProcessTrusted() else {
            AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary)
            note = "Turn on Eavesy in System Settings → Privacy & Security → Accessibility, then choose again."
            return
        }
        self.access = access
        note = ""
        lastAsked = Date()
        change(to: .opening)
        work = Task { [weak self] in
            do {
                try await self?.open()
                try await self?.look()
                self?.change(to: .ready)
            } catch { self?.end(Task.isCancelled ? "stopped" : "failed: " + error.localizedDescription) }
        }
    }

    func answer(_ yes: Bool) {
        guard case .review = state else { return }
        answer = yes
    }

    func end(_ how: String) {
        work?.cancel()
        work = nil
        window = nil
        nodes = []
        if wokeTree, let app, !app.isTerminated {
            let root = AXUIElementCreateApplication(app.processIdentifier)
            AXUIElementSetMessagingTimeout(root, 0.5)
            AXUIElementSetAttributeValue(root, "AXManualAccessibility" as CFString, kCFBooleanFalse)
            wokeTree = false
        }
        onEnd?(how)
        onEnd = nil
        onChange = nil
    }

    private func change(to next: State) {
        state = next
        onChange?()
    }

    // MARK: What the agent asks for

    func touch() { lastAsked = Date() }

    func refresh() throws {
        guard state == .ready else { throw DoError("Wait for the task to be ready. Use mac_wait.") }
        run { task in
            try await task.look()
            task.note = ""
        }
    }

    func act(_ request: BridgeRequest) throws {
        guard state == .ready, let window else { throw DoError("Wait for the task to be ready. Use mac_wait.") }
        guard access == .use else { throw DoError("The person only let you look at this app. Tell them what to do instead.") }
        guard steps < Self.maxSteps else { throw DoError("This task has used its \(Self.maxSteps) steps. Stop it and ask again if you need more.") }
        let control = try window.control(revision: request.revision, index: request.index, value: request.value)
        let step = MacPolicy.step(control)
        guard step != .never else { throw DoError("Paying stays with the person. Ask them to do this step themselves.") }
        let node = nodes[request.index ?? 0]
        steps += 1
        // One action for each view, whatever comes of it.
        self.window = nil
        run { task in try await task.perform(control, node, value: request.value, asking: step == .ask) }
    }

    /// Does one thing at a time. A step that fails leaves a note and a new view,
    /// so the agent can think again. It is never repeated on its own.
    private func run(_ body: @escaping @MainActor (MacTask) async throws -> Void) {
        change(to: .working)
        work = Task { [weak self] in
            guard let self else { return }
            do {
                try await body(self)
            } catch {
                guard !Task.isCancelled else { return }
                note = error.localizedDescription
                guard app?.isTerminated == false else { return end("failed: \(name) quit.") }
                if window == nil { try? await look() }
            }
            guard !Task.isCancelled else { return }
            change(to: .ready)
        }
    }

    // MARK: The app

    private func open() async throws {
        let options = NSWorkspace.OpenConfiguration()
        options.activates = false
        options.addsToRecentItems = false
        let opened = try await NSWorkspace.shared.openApplication(at: url, configuration: options)
        try Task.checkCancellation()
        guard opened.bundleIdentifier == bundle else { throw DoError("A different app opened.") }
        app = opened
        let root = AXUIElementCreateApplication(opened.processIdentifier)
        AXUIElementSetMessagingTimeout(root, 0.5)
        // Electron apps and Chrome build their tree only once something asks for it.
        // `end` puts it back.
        if attribute(root, "AXManualAccessibility") as? Bool == false {
            wokeTree = AXUIElementSetAttributeValue(root, "AXManualAccessibility" as CFString, kCFBooleanTrue) == .success
        }
        for _ in 0..<50 {
            if frontWindow(root) != nil { return }
            try await Task.sleep(for: .milliseconds(200))
        }
        throw DoError("\(name) has no open window. Ask the person to open one.")
    }

    private func frontWindow(_ root: AXUIElement) -> AXUIElement? {
        element(root, "AXFocusedWindow") ?? element(root, "AXMainWindow") ?? (attribute(root, "AXWindows") as? [AXUIElement])?.first
    }

    private func currentWindow() throws -> AXUIElement {
        guard let app, !app.isTerminated else { throw DoError("\(name) quit.") }
        let root = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetMessagingTimeout(root, 0.5)
        guard let front = frontWindow(root) else { throw DoError("\(name) has no open window. Ask the person to open one.") }
        return front
    }

    private func look() async throws {
        let front = try currentWindow()
        var (view, found) = try await scan(front)
        if view.controls.count < 5 {
            // A web page's tree can take a moment to appear.
            try await Task.sleep(for: .milliseconds(900))
            (view, found) = try await scan(front)
        }
        try Task.checkCancellation()
        window = view
        nodes = found
        source = front
    }

    /// Reads the window top to bottom, leaving out password fields and anything
    /// labelled as a secret.
    private func scan(_ front: AXUIElement) async throws -> (MacWindow, [AXUIElement]) {
        var view = MacWindow(title: MacPolicy.plain(string(front, "AXTitle"), limit: 200))
        var found: [AXUIElement] = []
        var stack = [front]
        var seen = 0
        let deadline = Date().addingTimeInterval(6)
        while let node = stack.popLast() {
            seen += 1
            if seen % 8 == 0 { await Task.yield(); try Task.checkCancellation() }
            guard seen <= 2500, Date() < deadline else { view.markCut(); break }
            let role = string(node, "AXRole")
            if string(node, "AXSubrole") == "AXSecureTextField" { continue }
            if role == "AXStaticText" || role == "AXHeading" {
                let text = [string(node, "AXValue"), string(node, "AXTitle")].first { !$0.isEmpty } ?? ""
                if !MacPolicy.isSecret(text) { view.add(text: MacPolicy.plain(text, limit: 500)) }
            } else if let control = Self.control(node, role: role) {
                if access == .look {
                    view.add(text: control.value.isEmpty ? control.label : control.label + ": " + control.value)
                } else if view.add(control) {
                    found.append(node)
                }
            }
            // Long lists hold every row they have; only the ones on screen count.
            let children = ["AXVisibleRows", "AXChildren"].lazy.compactMap { attribute(node, $0) as? [AXUIElement] }.first { !$0.isEmpty } ?? []
            stack.append(contentsOf: children.reversed())
        }
        return (view, found)
    }

    /// What an agent can do with this element, if anything.
    private static func control(_ node: AXUIElement, role: String) -> MacControl? {
        let fields = ["AXTextField", "AXTextArea", "AXComboBox"]
        guard fields.contains(role) || pressable.contains(role), attribute(node, "AXEnabled") as? Bool != false else { return nil }
        var label = ["AXTitle", "AXDescription", "AXPlaceholderValue", "AXHelp"].lazy.map { string(node, $0) }.first { !$0.isEmpty } ?? ""
        if label.isEmpty, let title = element(node, "AXTitleUIElement") {
            label = [string(title, "AXValue"), string(title, "AXTitle")].first { !$0.isEmpty } ?? ""
        }
        let subrole = string(node, "AXSubrole")
        if fields.contains(role) {
            var writable = DarwinBoolean(false)
            guard AXUIElementIsAttributeSettable(node, "AXValue" as CFString, &writable) == .success, writable.boolValue else { return nil }
            let hints = [label, string(node, "AXIdentifier"), string(node, "AXDOMIdentifier"), string(node, "AXHelp"), string(node, "AXPlaceholderValue")]
            guard !MacPolicy.isSecret(hints.joined(separator: " ")) else { return nil }
            if label.isEmpty { label = subrole == "AXSearchField" ? "Search" : "Text field" }
            return MacControl(kind: .fill, role: role, subrole: subrole, label: MacPolicy.plain(label, limit: 100), value: MacPolicy.plain(string(node, "AXValue"), limit: 200))
        }
        var actions: CFArray?
        guard AXUIElementCopyActionNames(node, &actions) == .success, (actions as? [String])?.contains(kAXPressAction) == true else { return nil }
        // Eavesy can't ask you about something it can't name.
        guard !label.isEmpty else { return nil }
        // A checkbox's value is a number, a pop-up's is its choice.
        let value = (attribute(node, "AXValue") as? NSNumber).map { $0.intValue == 0 ? "off" : "on" } ?? string(node, "AXValue")
        return MacControl(kind: .press, role: role, subrole: subrole, label: MacPolicy.plain(label, limit: 100), value: MacPolicy.plain(value, limit: 100),
                          opensPage: role == "AXLink" && MacPolicy.opensPage(attribute(node, "AXURL") as? URL))
    }

    private static let pressable: Set<String> = [
        "AXButton", "AXLink", "AXCheckBox", "AXRadioButton", "AXPopUpButton", "AXMenuButton", "AXMenuItem", "AXTab", "AXDisclosureTriangle", "AXCell",
    ]

    private func perform(_ control: MacControl, _ node: AXUIElement, value: String?, asking: Bool) async throws {
        if asking {
            try await approve(value.map { "Replace the text in “\(control.label)” with:\n\($0)" } ?? "Press “\(control.label)”")
        }
        try await waitWhileYouWork()
        // It has to be the same thing in the same window as the one that was
        // shown to the agent, and to you.
        guard let source, CFEqual(try currentWindow(), source), let now = Self.control(node, role: string(node, "AXRole")), now == control else {
            throw DoError("The window changed, so nothing was done. Look at the new view.")
        }
        if let value {
            guard AXUIElementSetAttributeValue(node, "AXValue" as CFString, value as CFString) == .success else {
                throw DoError("\(name) didn't take the text.")
            }
            try await Task.sleep(for: .milliseconds(300))
            note = string(node, "AXValue") == value ? "Typed into “\(control.label)”." : "Typed into “\(control.label)”, but the field shows something else. Check it."
            Self.log("agent.typed")
        } else {
            let status = AXUIElementPerformAction(node, kAXPressAction as CFString)
            // A press that opens a dialog can answer late.
            guard status == .success || status == .cannotComplete else { throw DoError("\(name) didn't take the press.") }
            note = status == .success ? "Pressed “\(control.label)”. Check the view for what it did." : "Pressed “\(control.label)”, but \(name) didn't confirm it. Check the view and don't repeat it."
            Self.log("agent.pressed")
            try await Task.sleep(for: .milliseconds(700))
        }
        try await look()
    }

    private func approve(_ step: String) async throws {
        answer = nil
        change(to: .review(step))
        for _ in 0..<6000 {
            try await Task.sleep(for: .milliseconds(100))
            guard let answer else { continue }
            guard answer else { throw DoError("The person said no to: \(step)") }
            change(to: .working)
            return
        }
        throw DoError("Nobody answered in ten minutes: \(step)")
    }

    /// Stays out of the way while you're using the same app.
    private func waitWhileYouWork() async throws {
        guard let any = CGEventType(rawValue: ~0) else { return }
        for _ in 0..<240 {
            guard app?.isActive == true, CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: any) < 2 else { return }
            try await Task.sleep(for: .milliseconds(500))
        }
        throw DoError("The person is using \(name), so nothing was done. Try again later.")
    }

    private static func log(_ event: String) {
        FileHandle.standardOutput.write(Data((event + "\n").utf8))
    }
}

// MARK: - The agent's side

extension DoWindow {
    func handleMac(_ request: BridgeRequest) throws -> [String: Any] {
        guard !isGuest else { throw DoError("Ask for apps from the Mac itself.") }
        if request.operation == "mac_propose" {
            guard let app = request.app, let goal = request.goal else { throw DoError("Name an app and say what you need it for.") }
            guard macTasks.count < 4 else { throw DoError("Four app requests are open. Finish or stop one first.") }
            guard macTasks.allSatisfy({ $0.id != request.request }), closedJobs[request.request] == nil else { throw DoError("Duplicate request. Check mac_status.") }
            let task = try MacTask(app: app, goal: goal, id: request.request)
            guard !macTasks.contains(where: { $0.name == task.name }) else { throw DoError("An agent already has or asked for \(task.name). Wait for that task to end.") }
            task.onChange = { [weak self] in self?.updateStatus() }
            task.onEnd = { [weak self, id = task.id] how in
                self?.closedJobs.record(id, how)
                self?.macTasks.removeAll { $0.id == id }
                self?.updateStatus()
            }
            macTasks.append(task)
            watchIdleApps()
            updateStatus()
            return ["job": task.id.uuidString, "state": task.status, "next": "The person chooses on this Mac. Use mac_wait."]
        }
        guard let id = request.job else { throw DoError("Which task? Pass its job ID.") }
        guard let task = macTasks.first(where: { $0.id == id }) else {
            guard let how = closedJobs[id] else { throw DoError("Unknown or expired task.") }
            return ["state": how]
        }
        task.touch()
        switch request.operation {
        case "mac_status", "mac_wait": break
        case "mac_look": try task.refresh()
        case "mac_act": try task.act(request)
        case "mac_stop":
            task.end("stopped")
            return ["state": "stopped"]
        default: throw DoError("Unknown app request.")
        }
        var result: [String: Any] = ["state": task.status, "app": task.name, "steps": task.steps]
        if let access = task.access { result["access"] = access.rawValue }
        if !task.note.isEmpty { result["note"] = task.note }
        if task.state == .ready, let access = task.access, let window = task.window { result["untrustedWindow"] = window.result(access) }
        return result
    }

    private func watchIdleApps() {
        guard idleWatch == nil else { return }
        idleWatch = Task { [weak self] in
            while let self, !macTasks.isEmpty {
                for task in macTasks where !task.needsYou && Date().timeIntervalSince(task.lastAsked) > MacTask.idleLimit { task.end("expired") }
                for task in macTasks where task.state == .proposed && Date().timeIntervalSince(task.lastAsked) > MacTask.idleLimit * 4 { task.end("expired") }
                try? await Task.sleep(for: .seconds(30))
            }
            self?.idleWatch = nil
        }
    }
}

// MARK: - Your side

struct MacTaskRow: View {
    @ObservedObject var task: MacTask
    /// A card can come up right where you were about to click, so its yes
    /// waits a moment each time it asks something new.
    @State private var armed = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            switch task.state {
            case .proposed:
                Text("A local agent wants to use \(task.name)").font(.headline)
                Text(verbatim: "It says: " + task.goal).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
                Text("Look lets it read the window. Use also lets it move around and type, and it asks you before anything that sends, saves or deletes. It lasts for this task only.")
                    .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                HStack {
                    Button("Don't Allow") { task.end("declined") }
                    Spacer()
                    Group {
                        Button("Look Only") { task.allow(.look) }
                        Button("Let It Use \(task.name)") { task.allow(.use) }
                    }.disabled(!armed)
                }
            case .review(let step):
                Text("A local agent asks, in \(task.name)").font(.headline)
                ScrollView {
                    Text(verbatim: step).textSelection(.enabled).fixedSize(horizontal: false, vertical: true).frame(maxWidth: .infinity, alignment: .leading)
                }.frame(maxHeight: 140)
                HStack {
                    Button("Stop Task", role: .destructive) { task.end("stopped by the person") }
                    Spacer()
                    Button("No") { task.answer(false) }
                    Button("Yes, Once") { task.answer(true) }.disabled(!armed)
                }
            case .opening, .ready, .working:
                HStack {
                    Text(task.access == .look ? "An agent can look at \(task.name)" : "An agent is using \(task.name)").font(.headline)
                    Spacer()
                    Button("Stop", role: .destructive) { task.end("stopped by the person") }
                }
                Text(verbatim: task.goal).font(.caption).foregroundStyle(.secondary).lineLimit(2)
            }
            if !task.note.isEmpty { Text(verbatim: task.note).font(.caption).lineLimit(3) }
        }.padding(10).background(.quaternary, in: RoundedRectangle(cornerRadius: 10))
        .task(id: task.state) {
            armed = false
            try? await Task.sleep(for: .milliseconds(800))
            if !Task.isCancelled { armed = true }
        }
    }
}

/// Shows what needs your answer over whatever you're doing, without taking
/// the keyboard from it.
@MainActor final class MacPrompt {
    private let panel = NSPanel(contentRect: NSRect(x: 0, y: 0, width: 440, height: 200),
                                styleMask: [.titled, .nonactivatingPanel, .fullSizeContentView], backing: .buffered, defer: false)
    private var shown: UUID?

    init() {
        panel.level = .floating
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false
        panel.becomesKeyOnlyIfNeeded = true
        panel.titleVisibility = .hidden
        panel.titlebarAppearsTransparent = true
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
    }

    func show(_ task: MacTask?) {
        guard let task else {
            shown = nil
            panel.orderOut(nil)
            return
        }
        guard shown != task.id || !panel.isVisible else { return }
        shown = task.id
        let host = NSHostingController(rootView: MacTaskRow(task: task).padding(14).frame(width: 440))
        // Grows with a note, like the one about Accessibility access.
        host.sizingOptions = [.preferredContentSize]
        panel.contentViewController = host
        panel.setContentSize(host.view.fittingSize)
        if let area = NSScreen.main?.visibleFrame {
            panel.setFrameOrigin(NSPoint(x: area.maxX - panel.frame.width - 16, y: area.maxY - panel.frame.height - 16))
        }
        panel.orderFrontRegardless()
    }
}
