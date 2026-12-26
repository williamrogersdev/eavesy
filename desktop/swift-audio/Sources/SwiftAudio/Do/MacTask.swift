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
    /// How much of a field's text is read.
    private static let valueLimit = 200
    /// A task whose agent has gone quiet gives the app back.
    static let idleLimit: TimeInterval = 15 * 60
    /// After this long without a word another agent can ask for the app. Pressing
    /// Esc in an agent stops it without telling anyone.
    static let quietLimit: TimeInterval = 60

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
    /// What was turned on to make the app describe its pages.
    private var wokeTree: String?
    private var answer: Bool?
    private var work: Task<Void, Never>?
    /// Told about every change, and once with how it ended.
    var onChange: (() -> Void)?
    var onEnd: ((String) -> Void)?
    /// Told when you give it the app, before it opens it.
    var onAllow: (() -> Void)?
    /// Another agent, quiet when this one asked, has the app until you allow this.
    @Published var takesOver = false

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

    var isQuiet: Bool { Self.isQuiet(state, for: Date().timeIntervalSince(lastAsked)) }

    /// Never while it's doing something or waiting for you.
    static func isQuiet(_ state: State, for seconds: TimeInterval) -> Bool { state == .ready && seconds > quietLimit }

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
            note = "Turn on Eavesy in System Settings → Privacy & Security → \(PermissionGuide.controlList), then choose again."
            return
        }
        onAllow?()
        onAllow = nil
        self.access = access
        note = ""
        lastAsked = Date()
        change(to: .opening)
        work = Task { [weak self] in
            do {
                try await self?.open()
                try await self?.look(first: true)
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
        if let switchedOn = wokeTree, let app, !app.isTerminated {
            let root = AXUIElementCreateApplication(app.processIdentifier)
            AXUIElementSetMessagingTimeout(root, 0.5)
            AXUIElementSetAttributeValue(root, switchedOn as CFString, kCFBooleanFalse)
            wokeTree = nil
        }
        onEnd?(how)
        onEnd = nil
        onAllow = nil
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
        run { task in try await task.look() }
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
        // What the last step did says nothing about this one.
        note = ""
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
        let opened: NSRunningApplication
        if let running = NSRunningApplication.runningApplications(withBundleIdentifier: bundle).first(where: { !$0.isTerminated && hasWindow($0) }) {
            // Opening an app that's running can bring it forward, whatever the options say.
            opened = running
        } else {
            let front = NSWorkspace.shared.frontmostApplication
            let options = NSWorkspace.OpenConfiguration()
            options.activates = false
            options.addsToRecentItems = false
            opened = try await NSWorkspace.shared.openApplication(at: url, configuration: options)
            try Task.checkCancellation()
            if let front, front != opened { try await keepInFront(front, over: opened) }
        }
        guard opened.bundleIdentifier == bundle else { throw DoError("A different app opened.") }
        app = opened
        let root = AXUIElementCreateApplication(opened.processIdentifier)
        AXUIElementSetMessagingTimeout(root, 0.5)
        // Electron apps and Chrome build their tree only once something asks for it,
        // each its own way. `end` puts it back.
        if attribute(root, "AXManualAccessibility") as? Bool == false {
            if AXUIElementSetAttributeValue(root, "AXManualAccessibility" as CFString, kCFBooleanTrue) == .success { wokeTree = "AXManualAccessibility" }
        } else if opensPages, !bundle.hasPrefix("com.apple."), attribute(root, "AXEnhancedUserInterface") as? Bool != true {
            // Chrome answers this with an error and does it all the same.
            AXUIElementSetAttributeValue(root, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
            wokeTree = "AXEnhancedUserInterface"
        }
        for _ in 0..<50 {
            if frontWindow(root) != nil { return }
            try await Task.sleep(for: .milliseconds(200))
        }
        throw DoError("\(name) has no open window. Ask the person to open one.")
    }

    /// Some apps, like Chrome, come forward by themselves as they start. Puts
    /// the app you were in back and stops there: after that it's you who switched.
    private func keepInFront(_ front: NSRunningApplication, over opened: NSRunningApplication) async throws {
        var came = false
        for _ in 0..<30 {
            if opened.isActive {
                came = true
                // Right after an app comes forward macOS can say yes and do nothing,
                // so this asks again until it's done.
                AXUIElementSetAttributeValue(AXUIElementCreateApplication(front.processIdentifier), "AXFrontmost" as CFString, kCFBooleanTrue)
            } else if came {
                return
            }
            try await Task.sleep(for: .milliseconds(100))
        }
    }

    private func hasWindow(_ app: NSRunningApplication) -> Bool {
        let root = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetMessagingTimeout(root, 0.5)
        return frontWindow(root) != nil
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

    /// A browser builds a page's tree only once something reads it, and again
    /// after each load. Until then the window looks finished without its page,
    /// so this waits for it. A window with no page at all, like a new tab, is
    /// only waited for the first time.
    private func look(first: Bool = false) async throws {
        let front = try currentWindow()
        var (view, found, page) = try await scan(front)
        for attempt in 0..<6 {
            let expected = first && page == .none && (opensPages || wokeTree != nil)
            guard page == .loading || expected || (attempt == 0 && view.controls.count < 5) else { break }
            try await Task.sleep(for: .milliseconds(600))
            (view, found, page) = try await scan(front)
        }
        try Task.checkCancellation()
        window = view
        nodes = found
        source = front
    }

    private enum Page { case none, loading, shown }

    /// Whether this app is a browser.
    private lazy var opensPages: Bool = {
        guard let page = URL(string: "https://example.com") else { return false }
        return NSWorkspace.shared.urlsForApplications(toOpen: page).contains { Bundle(url: $0)?.bundleIdentifier == bundle }
    }()

    /// Reads the window top to bottom, leaving out password fields and anything
    /// labelled as a secret.
    private func scan(_ front: AXUIElement) async throws -> (MacWindow, [AXUIElement], Page) {
        var view = MacWindow(title: MacPolicy.plain(string(front, "AXTitle"), limit: 200))
        var found: [AXUIElement] = []
        var stack = [front]
        var seen = 0
        var page = Page.none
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
            if role == "AXWebArea", page != .shown { page = children.isEmpty ? .loading : .shown }
            stack.append(contentsOf: children.reversed())
        }
        return (view, found, page)
    }

    /// What an agent can do with this element, if anything.
    private static func control(_ node: AXUIElement, role: String) -> MacControl? {
        var fields = ["AXTextField", "AXTextArea", "AXComboBox"]
        // Chrome's number fields. Elsewhere it's a pair of arrows with no text.
        if role == "AXIncrementor", isInPage(node) { fields.append(role) }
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
            return MacControl(kind: .fill, role: role, subrole: subrole, label: MacPolicy.plain(label, limit: 100), value: MacPolicy.plain(text(node), limit: valueLimit))
        }
        var actions: CFArray?
        guard AXUIElementCopyActionNames(node, &actions) == .success, (actions as? [String])?.contains(kAXPressAction) == true else { return nil }
        // Eavesy can't ask you about something it can't name.
        guard !label.isEmpty else { return nil }
        // A checkbox's value is a number, a pop-up's is its choice.
        let value = (attribute(node, "AXValue") as? NSNumber).map { $0.intValue == 0 ? "off" : "on" } ?? string(node, "AXValue")
        return MacControl(kind: .press, role: role, subrole: subrole, label: MacPolicy.plain(label, limit: 100), value: MacPolicy.plain(value, limit: 100),
                          address: role == "AXLink" ? attribute(node, "AXURL") as? URL : nil)
    }

    /// What a field holds. A number field can answer with a number.
    private static func text(_ node: AXUIElement) -> String {
        (attribute(node, "AXValue") as? NSNumber)?.stringValue ?? string(node, "AXValue")
    }

    private static let pressable: Set<String> = [
        "AXButton", "AXLink", "AXCheckBox", "AXRadioButton", "AXPopUpButton", "AXMenuButton", "AXMenuItem", "AXTab", "AXDisclosureTriangle", "AXCell",
    ]

    private func perform(_ control: MacControl, _ node: AXUIElement, value: String?, asking: Bool) async throws {
        if asking {
            try await approve(value.map { "Replace the text in “\(control.label)”:\n\(Self.shortened(control.value))\n\nWith:\n\($0)" } ?? "Press “\(control.label)”")
        }
        try await waitWhileYouWork()
        // It has to be the same thing in the same window as the one that was
        // shown to the agent, and to you.
        guard let source, CFEqual(try currentWindow(), source), let now = Self.control(node, role: string(node, "AXRole")), now == control else {
            throw DoError("The window changed, so nothing was done. Look at the new view.")
        }
        if let value {
            note = try await type(value, into: node)
                ? "Typed into “\(control.label)”."
                : "Typed into “\(control.label)”, but the field shows something else. Check it."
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

    /// A long value was cut when it was read; say so on the card.
    private static func shortened(_ value: String) -> String { value.count < valueLimit ? value : value + "… (and more)" }

    /// Puts the text in the field and reads it back. False if the field ended up
    /// with something else, as one that formats what you type does.
    private func type(_ value: String, into node: AXUIElement) async throws -> Bool {
        let before = Self.text(node)
        if Self.isInPage(node) {
            // Safari puts the text wherever the page's own cursor is and calls that
            // a success, so the cursor goes in this field first. Selecting does that
            // with the app in the background; focusing the field brings it forward.
            var start = CFRange(location: 0, length: 0)
            let selected = AXValueCreate(.cfRange, &start).map { AXUIElementSetAttributeValue(node, "AXSelectedTextRange" as CFString, $0) }
            if selected != .success {
                AXUIElementSetAttributeValue(node, "AXFocused" as CFString, kCFBooleanTrue)
                guard try await settles({ attribute(node, "AXFocused") as? Bool == true }) else {
                    throw DoError("\(name) didn't put its cursor in that field, so nothing was typed.")
                }
            }
        }
        guard AXUIElementSetAttributeValue(node, "AXValue" as CFString, value as CFString) == .success else {
            throw DoError("\(name) didn't take the text.")
        }
        if try await settles({ Self.text(node) == value }) { return true }
        guard Self.text(node) != before else { throw DoError("\(name) didn't take the text. The field is as it was.") }
        return false
    }

    /// Whether something becomes true within a second.
    private func settles(_ check: () -> Bool) async throws -> Bool {
        for _ in 0..<10 {
            if check() { return true }
            try await Task.sleep(for: .milliseconds(100))
        }
        return check()
    }

    private static func isInPage(_ node: AXUIElement) -> Bool {
        var next: AXUIElement? = node
        for _ in 0..<100 {
            guard let here = next else { return false }
            if string(here, "AXRole") == "AXWebArea" { return true }
            next = element(here, "AXParent")
        }
        return false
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
            let holding = macTasks.first { $0.name == task.name && $0.isQuiet }
            guard !macTasks.contains(where: { $0.name == task.name && $0.id != holding?.id }) else {
                throw DoError("An agent already has or asked for \(task.name). If that was you, go on with that job. If not, ask again in a minute.")
            }
            if holding != nil {
                task.onAllow = { [weak self] in
                    // The card says so, whether or not that agent has gone on since.
                    self?.macTasks.filter { $0.name == task.name && $0.id != task.id }.forEach { $0.end("given to another agent") }
                }
                task.takesOver = true
            }
            task.onChange = { [weak self] in self?.updateStatus() }
            task.onEnd = { [weak self, id = task.id, name = task.name] how in
                self?.closedJobs.record(id, how)
                self?.macTasks.removeAll { $0.id == id }
                self?.macTasks.filter { $0.name == name }.forEach { $0.takesOver = false }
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

/// The look of Eavesy's cards that float over other apps: the HUD's dark coat
/// and marigold (`--ev-hud*` and `--ev-manila` in tokens.css), in light mode too.
private enum Coat {
    static let fill = Color(red: 22 / 255, green: 19 / 255, blue: 18 / 255).opacity(0.97)
    static let ink = Color(red: 246 / 255, green: 239 / 255, blue: 228 / 255)
    static let quiet = ink.opacity(0.62)
    static let line = Color(red: 1, green: 240 / 255, blue: 220 / 255).opacity(0.14)
    static let marigold = Color(red: 226 / 255, green: 184 / 255, blue: 102 / 255)
    static let onMarigold = Color(red: 43 / 255, green: 29 / 255, blue: 5 / 255)
}

private struct CardButton: ButtonStyle {
    var primary = false
    @Environment(\.isEnabled) private var enabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label.font(.system(size: 12)).lineLimit(1).padding(.horizontal, 10).padding(.vertical, 5)
            .foregroundStyle(primary ? Coat.onMarigold : Coat.ink)
            .background(primary ? Coat.marigold : .clear, in: RoundedRectangle(cornerRadius: 8))
            .overlay { RoundedRectangle(cornerRadius: 8).strokeBorder(Coat.line, lineWidth: primary ? 0 : 1) }
            .contentShape(Rectangle())
            .opacity(enabled ? (configuration.isPressed ? 0.75 : 1) : 0.45)
    }
}

struct MacTaskRow: View {
    @ObservedObject var task: MacTask
    /// A card can come up right where you were about to click, so its yes
    /// waits a moment each time it asks something new.
    @State private var armed = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            switch task.state {
            case .proposed:
                title("A local agent wants to use \(task.name)")
                Text(verbatim: "It says: " + task.goal).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
                small("Look lets it read the window. Use also lets it move around and type, and it asks you before anything that sends, saves or deletes. It lasts for this task only.")
                    .fixedSize(horizontal: false, vertical: true)
                if task.takesOver { small("Another agent still has \(task.name). Allowing this ends its task.").fixedSize(horizontal: false, vertical: true) }
                if !task.note.isEmpty { Text(verbatim: task.note).foregroundStyle(Coat.marigold).fixedSize(horizontal: false, vertical: true) }
                HStack(spacing: 6) {
                    Button("Don't allow") { task.end("declined") }
                    Spacer(minLength: 0)
                    Button("Look only") { task.allow(.look) }.disabled(!armed)
                    Button("Let it use \(task.name)") { task.allow(.use) }.buttonStyle(CardButton(primary: true)).disabled(!armed)
                }
            case .review(let step):
                title("A local agent asks, in \(task.name)")
                // As tall as the step, until it needs to scroll.
                ViewThatFits(in: .vertical) {
                    words(step)
                    ScrollView { words(step) }
                }.frame(maxHeight: 180)
                HStack(spacing: 6) {
                    Button("Stop task") { task.end("stopped by the person") }
                    Spacer(minLength: 0)
                    Button("No") { task.answer(false) }
                    Button("Yes, once") { task.answer(true) }.buttonStyle(CardButton(primary: true)).disabled(!armed)
                }
            case .opening, .ready, .working:
                HStack {
                    title(task.access == .look ? "An agent can look at \(task.name)" : "An agent is using \(task.name)")
                    Spacer(minLength: 0)
                    Button("Stop") { task.end("stopped by the person") }
                }
                small(task.goal).lineLimit(2)
                if !task.note.isEmpty { small(task.note).lineLimit(3) }
            }
        }
        .font(.system(size: 13)).buttonStyle(CardButton()).foregroundStyle(Coat.ink).padding(12)
        .background(Coat.fill, in: RoundedRectangle(cornerRadius: 14))
        .overlay { RoundedRectangle(cornerRadius: 14).strokeBorder(Coat.line) }
        .environment(\.colorScheme, .dark)
        .task(id: task.state) {
            armed = false
            try? await Task.sleep(for: .milliseconds(800))
            if !Task.isCancelled { armed = true }
        }
    }

    private func title(_ text: String) -> some View {
        Text(verbatim: text).font(.system(size: 13, weight: .semibold)).fixedSize(horizontal: false, vertical: true)
    }

    private func small(_ text: String) -> some View {
        Text(verbatim: text).font(.system(size: 12)).foregroundStyle(Coat.quiet)
    }

    private func words(_ step: String) -> some View {
        Text(verbatim: step).textSelection(.enabled).fixedSize(horizontal: false, vertical: true).frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// Borderless panels refuse the keyboard unless told otherwise, and selecting
/// text on the card needs it.
private final class CardPanel: NSPanel {
    override var canBecomeKey: Bool { true }
}

/// Shows what needs your answer over whatever you're doing, without taking
/// the keyboard from it.
@MainActor final class MacPrompt {
    private static let width: CGFloat = 380
    private static let margin: CGFloat = 16
    private let panel = CardPanel(contentRect: NSRect(x: 0, y: 0, width: MacPrompt.width, height: 200),
                                  styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
    private var shown: UUID?
    private var keeper: Task<Void, Never>?

    init() {
        // With the Claude and Codex card (card.rs), above notifications: one over a
        // button would take the click meant for it. They stay in Notification Center.
        panel.level = .statusBar
        // The scroll bar takes its colour from here, not from the card.
        panel.appearance = NSAppearance(named: .darkAqua)
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false
        panel.becomesKeyOnlyIfNeeded = true
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
    }

    func show(_ task: MacTask?) {
        guard let task else {
            shown = nil
            keeper?.cancel()
            panel.orderOut(nil)
            return
        }
        guard shown != task.id || !panel.isVisible else { return }
        shown = task.id
        let host = NSHostingController(rootView: MacTaskRow(task: task).frame(width: Self.width))
        // Grows with a note, like the one about Accessibility access.
        host.sizingOptions = [.preferredContentSize]
        panel.contentViewController = host
        panel.setContentSize(host.view.fittingSize)
        let area = NSScreen.main?.visibleFrame
        place(in: area)
        panel.orderFrontRegardless()
        keeper?.cancel()
        keeper = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(500))
                guard !Task.isCancelled, let self else { return }
                place(in: area)
            }
        }
    }

    /// Top right, below the card for Claude and Codex when that's up: both can
    /// ask at once, and one must not hide the other.
    private func place(in area: NSRect?) {
        guard let area else { return }
        let origin = Self.origin(for: panel.frame.size, in: area, around: Self.eavesyWindows())
        if panel.frame.origin != origin { panel.setFrameOrigin(origin) }
    }

    static func origin(for size: NSSize, in area: NSRect, around others: [NSRect]) -> NSPoint {
        var frame = NSRect(x: area.maxX - size.width - margin, y: area.maxY - size.height - margin, width: size.width, height: size.height)
        for other in others.sorted(by: { $0.maxY > $1.maxY }) where other.intersects(frame) { frame.origin.y = other.minY - size.height - 4 }
        guard frame.minY < area.minY else { return frame.origin }
        // No room below: beside them instead.
        let left = others.filter { $0.maxX > area.maxX - size.width - margin }.map(\.minX).min() ?? area.maxX
        return NSPoint(x: max(area.minX, left - size.width - 4), y: area.maxY - size.height - margin)
    }

    /// Where the Eavesy app that started this has its floating cards, in screen
    /// points from the bottom left.
    private static func eavesyWindows() -> [NSRect] {
        guard let top = NSScreen.screens.first?.frame.maxY,
              let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return [] }
        return windows.compactMap { window in
            guard window[kCGWindowOwnerPID as String] as? pid_t == getppid(), window[kCGWindowLayer as String] as? Int ?? 0 > 0,
                  let bounds = window[kCGWindowBounds as String] as? NSDictionary, let frame = CGRect(dictionaryRepresentation: bounds),
                  // A card, not the launcher or something laid over the whole screen.
                  frame.width <= 420 else { return nil }
            return NSRect(x: frame.minX, y: top - frame.maxY, width: frame.width, height: frame.height)
        }
    }
}
