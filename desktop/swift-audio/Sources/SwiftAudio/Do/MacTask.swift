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
        /// Waiting for you to say yes to one step. `every` says what else a yes
        /// for the whole task would cover, if it can be given.
        case review(String, every: String?)
        /// Showing you what to do yourself, and waiting until you have.
        case pointing(MacGuide)
    }

    enum Answer { case no, once, task }

    static let maxSteps = 100
    /// How much of a field's text is read.
    private var valueLimit: Int { level == .ask ? 200 : 8000 }
    /// A task whose agent has gone quiet gives the app back.
    static let idleLimit: TimeInterval = 15 * 60
    /// After this long without a word another agent can ask for the app. Pressing
    /// Esc in an agent stops it without telling anyone.
    static let quietLimit: TimeInterval = 60

    let id: UUID
    let name: String
    let goal: String
    /// Who's asking, as its process says, never as it says itself.
    let agent: String
    /// The project folder it works in, to tell two sessions of one agent apart.
    let folder: String?
    /// It works in the cloud, such as a Claude project, and may be asking while
    /// you're not looking. It never gets a yes for the whole task.
    let cloud: Bool
    /// Eavesy itself, doing something you asked it for.
    let isEavesy: Bool
    /// How much you let this agent do without asking. Full access from its card changes it.
    private(set) var level: MacLevel
    /// How long full access would last, or nil if Eavesy can't tell which program this is.
    let lasts: MacLasts?
    /// You pressed Stop on this agent before, so this request asks whatever its level is.
    let stopped: Bool
    /// An app that holds secrets, runs commands or changes the Mac.
    let isSensitive: Bool
    private let url: URL
    private let bundle: String
    @Published private(set) var state = State.proposed
    @Published private(set) var access: MacAccess?
    @Published private(set) var note = ""
    /// The last step did what was asked, so another can build on it. The note says the same in words.
    private(set) var wentWell = false
    /// macOS has a prompt up that only you can answer.
    @Published private(set) var waitsForMac = false
    /// What you said yes to for the rest of this task.
    @Published private(set) var allowed: Set<MacStanding> = []
    /// Whether that includes clicks on what has no name, for an agent that asks only before
    /// big steps.
    @Published private(set) var allowsUnnamed = false
    /// Whether that includes pictures.
    @Published private(set) var allowsPictures = false
    /// The spot a click would land on, for the card.
    @Published private(set) var spot: NSImage?
    private(set) var picture: MacPicture?
    private(set) var window: MacWindow?
    /// What the window showed right before a step, to tell when that step shows.
    private var before: MacWindow?
    /// How long the last reading of it took.
    private var readingTook = Duration.zero
    private(set) var steps = 0
    private(set) var lastAsked = Date()
    private var nodes: [AXUIElement] = []
    private var secretNodes: [AXUIElement] = []
    /// The fields this agent typed in, with what it left there.
    private var written: [(node: AXUIElement, text: String)] = []
    /// The text last selected, and the step that did it.
    private var selected: (node: AXUIElement, text: String, step: Int)?
    private let pointer = MacPointer()
    private var asksForACopy = false
    /// What you answered to the step it's showing you.
    private var guided: MacGuided?
    /// You asked to see where, so the app comes forward now.
    private var showNow = false
    /// The arrow is up, and says all the bar would.
    private(set) var showsTheWay = false
    private var source: AXUIElement?
    private var app: NSRunningApplication?
    /// What was turned on to make the app describe its pages.
    private var wokeTree: String?
    private var answer: Answer?
    private var range = MacRange.first
    private var work: Task<Void, Never>?
    /// Told about every change, and once with how it ended.
    var onChange: (() -> Void)?
    var onEnd: ((String) -> Void)?
    /// Told when you give it the app, before it opens it.
    var onAllow: (() -> Void)?
    /// Another agent, quiet when this one asked, has the app until you allow this.
    @Published var takesOver = false

    init(app wanted: String, goal: String, id: UUID, agent: String? = nil, folder: String? = nil, cloud: Bool = false, isEavesy: Bool = false, level: MacLevel = .ask, lasts: MacLasts? = nil, stopped: Bool = false) throws {
        let shown = MacPolicy.plain(goal, limit: 400)
        guard !shown.isEmpty, goal.unicodeScalars.count <= 400 else { throw DoError("Say what you need the app for, in up to 400 characters.") }
        guard let url = appURL(wanted) else { throw DoError("No app with that name in Applications. Use its installed name.") }
        let app = Bundle(url: url)
        let bundle = app?.bundleIdentifier
        let documents = app?.object(forInfoDictionaryKey: "CFBundleDocumentTypes") as? [[String: Any]] ?? []
        // An agent in the cloud asks for each task and each step, whatever it says.
        let level = cloud ? MacLevel.ask : level
        let refusal = MacPolicy.refusal(bundle: bundle, roles: documents.compactMap { $0["CFBundleTypeRole"] as? String })
        if let refusal, level == .ask || MacPolicy.isEavesy(bundle) { throw DoError(refusal) }
        guard !MacPolicy.asksForMac(bundle) else { throw DoError("That's where macOS asks the person something, so only they can answer it. Tell them.") }
        isSensitive = refusal != nil
        self.level = level
        self.lasts = lasts
        self.stopped = stopped
        self.id = id
        self.cloud = cloud
        self.goal = shown
        self.isEavesy = isEavesy
        let asking = MacPolicy.plain(agent ?? "", limit: 60)
        self.agent = isEavesy ? "Eavesy" : !asking.isEmpty ? asking : cloud ? Self.unnamedCloud : Self.unnamed
        let place = MacPolicy.plain(folder ?? "", limit: 40)
        self.folder = place.isEmpty ? nil : place
        self.url = url
        self.bundle = bundle ?? ""
        name = url.deletingPathExtension().lastPathComponent
    }

    /// Whether it can have this app without a card.
    var needsNoCard: Bool { !stopped && (level == .full || level == .bigSteps && !isSensitive) }

    private func rule(_ control: MacControl) -> MacStep { MacPolicy.step(control, at: level) }

    var needsYou: Bool {
        switch state {
        case .proposed, .review, .pointing: return true
        default: return false
        }
    }

    /// Everything you said yes to for the whole task, for the card.
    var standing: [String] {
        (allowsPictures ? ["pictures"] : []) + allowed.map(\.phrase).sorted()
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
        case .pointing: return "pointing"
        }
    }

    // MARK: What you decide

    func allow(_ access: MacAccess) {
        guard state == .proposed else { return }
        guard AXIsProcessTrusted() else {
            MacBlock.askForAccess()
            note = "Turn on Eavesy in \(MacBlock.place), then choose again."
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
                self?.did("Started")
            } catch { self?.end(Task.isCancelled ? "stopped" : "failed: " + error.localizedDescription) }
        }
    }

    /// Full access from now on, starting with this app.
    func allowEverything() {
        guard state == .proposed, lasts != nil, AXIsProcessTrusted() else { return allow(.use) }
        level = .full
        tell(["pressed": "full"])
        allow(.use)
    }

    /// Lets it go on as before you pressed Stop.
    func carryOn() {
        guard state == .proposed, stopped else { return }
        tell(["pressed": "resume"])
        allow(.use)
    }

    /// Stop, for everything this agent is doing. One that doesn't have to ask could just
    /// start again, so its next request asks. Its level can have changed since this task
    /// began, so Eavesy always hears of it.
    func stop() {
        tell(["pressed": "stop"])
        end("stopped by the person")
    }

    private func tell(_ what: [String: String]) {
        var line = what
        line["job"] = id.uuidString
        guard let data = try? JSONSerialization.data(withJSONObject: line) else { return }
        // Throws nothing once Eavesy has quit: the task still has to end.
        try? FileHandle.standardOutput.write(contentsOf: data + Data("\n".utf8))
    }

    /// For Activity: who did what kind of thing in which app, never what was on screen.
    private func did(_ step: String) { tell(["agent": agent, "app": name, "did": step]) }

    /// Keeps what an arrow asks you to copy out of the clipboard history.
    private func copying(_ what: String) {
        try? FileHandle.standardOutput.write(contentsOf: Data("copying.\(id.uuidString).\(what)\n".utf8))
    }

    func answer(_ answer: Answer) {
        guard case .review(_, let every) = state, answer != .task || every != nil else { return }
        self.answer = answer
    }

    func answer(_ answer: MacGuided) {
        guard case .pointing = state else { return }
        if answer == .stop { return stop() }
        guided = answer
    }

    func showMe() { showNow = true }

    func end(_ how: String) {
        work?.cancel()
        work = nil
        window = nil
        nodes = []
        secretNodes = []
        pointer.stop()
        showsTheWay = false
        MacSecrets.shared.end(id)
        allowed = []
        allowsUnnamed = false
        picture = nil
        spot = nil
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

    func refresh(_ range: MacRange = .first) throws {
        guard state == .ready else { throw DoError("Wait for the task to be ready. Use mac_wait.") }
        guard !range.menus || access == .use else { throw DoError("The person only let you look at this app's window.") }
        // A browser's menus list pages you've been to, which nobody shared.
        guard !range.menus || !opensPages || level == .full else { throw DoError("Eavesy doesn't read a browser's menus. Use the controls in its window.") }
        run { task in try await task.look(range) }
    }

    /// Moves a page of the window up or down. It presses nothing.
    func scroll(_ request: BridgeRequest) throws {
        guard let direction = request.direction, ["up", "down"].contains(direction) else { throw DoError("Scroll up or down.") }
        guard let window, request.revision == window.revision, request.index.map(window.controls.indices.contains) ?? true else {
            throw DoError("That view is out of date. Read mac_status again.")
        }
        let inPage = nodes.indices.filter { !window.controls[$0].place.isEmpty }
        let edge = (direction == "down" ? inPage.last : inPage.first).map { nodes[$0] }
        let around = request.index.map { nodes[$0] }
        let more = window.cut
        try step { task in try await task.move(down: direction == "down", from: around, edge: edge, more: more) }
    }

    func takePicture() throws {
        guard state == .ready else { throw DoError("Wait for the task to be ready. Use mac_wait.") }
        guard #available(macOS 14.0, *) else { throw DoError("Pictures need macOS 14 or later.") }
        guard CGPreflightScreenCaptureAccess() else {
            CGRequestScreenCaptureAccess()
            throw DoError("Ask the person to turn on Eavesy in System Settings → Privacy & Security → Screen Recording, then try again.")
        }
        run { task in try await task.shoot() }
    }

    func click(_ request: BridgeRequest) throws { try gesture(request, .init(how: request.how, item: request.item)) }

    func typeAt(_ request: BridgeRequest) throws { try gesture(request, .typing(request.value)) }

    private func gesture(_ request: BridgeRequest, _ gesture: MacGesture) throws {
        let (picture, spot, point) = try place(request, x: request.x, y: request.y)
        try step { task in try await task.click(point, gesture, spot: picture.spot(spot), in: picture.frame) }
    }

    func drag(_ request: BridgeRequest) throws {
        let (picture, from, start) = try place(request, x: request.x, y: request.y)
        let (_, to, end) = try place(request, x: request.toX, y: request.toY)
        guard from != to else { throw DoError("Drag to another spot. To click, use mac_click.") }
        try step { task in try await task.drag(start, to: end, spot: picture.spot(from, to: to), in: picture.frame) }
    }

    /// A pixel in the latest picture, and where that is on screen.
    private func place(_ request: BridgeRequest, x: Int?, y: Int?) throws -> (MacPicture, CGPoint, CGPoint) {
        guard let picture, let revision = window?.revision, request.revision == revision else { throw DoError("Take a picture first with mac_picture, and use that one.") }
        guard let x, let y, let point = MacPicture.point(x: x, y: y, width: picture.image.width, height: picture.image.height, frame: picture.frame) else { throw DoError("That's outside the picture.") }
        return (picture, CGPoint(x: x, y: y), point)
    }

    func press(_ request: BridgeRequest) throws {
        guard let window, request.revision == window.revision, request.index.map(window.controls.indices.contains) ?? true else {
            throw DoError("That view is out of date. Read mac_status again.")
        }
        if let with = request.with, !with.isEmpty {
            let shortcut = try MacShortcut(key: request.key, with: with, anywhere: level == .full)
            guard request.index == nil else { throw DoError("A shortcut works on the whole window. Leave out index.") }
            return try step { task in try await task.press(shortcut) }
        }
        guard let key = request.key.flatMap(MacKey.init) else { throw DoError("Keys are " + MacKey.allCases.map(\.rawValue).joined(separator: ", ") + ".") }
        let field = request.index.map { (control: window.controls[$0], node: nodes[$0]) }
        guard field.map({ $0.control.kind == .fill }) ?? true else { throw DoError("Pass the index of a field, or none.") }
        try step { task in try await task.press(key, in: field, sites: request.sites ?? []) }
    }

    /// Shows you one thing to do yourself. It does nothing in the app, so it
    /// works when the agent may only look.
    func point(_ request: BridgeRequest) throws {
        guard state == .ready, let window else { throw DoError("Wait for the task to be ready. Use mac_wait.") }
        guard request.revision == window.revision else { throw DoError("That view is out of date. Read mac_status again.") }
        guard steps < Self.maxSteps || level != .ask else { throw DoError("This task has used its \(Self.maxSteps) steps. Stop it and ask again if you need more.") }
        let guide = try MacGuide(note: request.note, until: request.until)
        let target: MacTarget
        switch (request.index, request.secret, request.x, request.y) {
        case (let index?, nil, nil, nil) where nodes.indices.contains(index): target = .node(nodes[index])
        case (nil, let index?, nil, nil) where secretNodes.indices.contains(index): target = .node(secretNodes[index])
        case (nil, nil, let x?, let y?):
            guard let picture else { throw DoError("Take a picture first with mac_picture, and point in that one.") }
            guard let spot = MacPicture.point(x: x, y: y, width: picture.image.width, height: picture.image.height, frame: picture.frame) else { throw DoError("That's outside the picture.") }
            target = .spot(CGPoint(x: spot.x - picture.frame.minX, y: spot.y - picture.frame.minY))
        default: throw DoError("Point at one thing: a control's index, a secret's, or x and y in the picture.")
        }
        guard range.menus == false else { throw DoError("Eavesy can't point into a closed menu. Say which menu to open in the note, and point at something in the window.") }
        if guide.until == .filled {
            guard case .node(let node) = target, Self.fields.contains(string(node, "AXRole")) else { throw DoError("Only a field can be filled in. Use another until.") }
        }
        steps += 1
        self.window = nil
        picture = nil
        run { task in try await task.show(guide, at: target) }
    }

    /// Keeps a secret the window shows, for this agent to put somewhere else
    /// without seeing it. Nothing leaves Eavesy until you say yes to where it goes.
    func copySecret(_ request: BridgeRequest) throws -> [String: Any] {
        let (spot, node) = try secret(request)
        try MacGuard.checkLock()
        guard string(node, "AXSubrole") != "AXSecureTextField" else { throw DoError("macOS keeps what's in a password field to itself. Use mac_point so the person can copy it.") }
        guard var now = secret(node, role: string(node, "AXRole")) else { throw DoError("The window changed. Look at it again.") }
        now.place = Self.site(of: node)
        guard now == spot else { throw DoError("The window changed. Look at it again.") }
        let text = Self.text(node).trimmingCharacters(in: .whitespacesAndNewlines)
        guard let value = spot.kind == .field ? text : MacPolicy.keys(in: text).first else { throw DoError("The window changed. Look at it again.") }
        let place = Self.known(spot.place) ? spot.place : name
        let held = try MacSecrets.shared.keep(value, called: MacPolicy.fingerprint(value) ?? "“\(spot.label)”", from: place, job: id, agent: agent, folder: folder)
        return ["held": held.id.uuidString, "name": held.name]
    }

    func pasteSecret(_ request: BridgeRequest) throws {
        guard let held = request.held.flatMap({ MacSecrets.shared.find($0, agent: agent, folder: folder) }) else { throw DoError("Eavesy isn't holding that secret any more. Copy it again with mac_secret_copy.") }
        let into: MacSecretField
        let node: AXUIElement
        if let index = request.index, request.secret == nil {
            guard state == .ready, !cloud, access == .use, let window, request.revision == window.revision, window.controls.indices.contains(index) else { throw DoError("That view is out of date, or you can't type in this app. Read mac_status again.") }
            guard window.controls[index].kind == .fill, rule(window.controls[index]) != .never else { throw DoError("That isn't a field a secret can go in.") }
            into = .plain(window.controls[index])
            node = nodes[index]
        } else {
            let (spot, found) = try secret(request)
            guard spot.kind == .field else { throw DoError("That isn't a field. Pass the index of one a secret can go in.") }
            into = .secret(spot)
            node = found
        }
        try step { task in try await task.put(held, into: into, node) }
    }

    /// One of the secrets in the latest view.
    private func secret(_ request: BridgeRequest) throws -> (MacSecretSpot, AXUIElement) {
        guard state == .ready, let window else { throw DoError("Wait for the task to be ready. Use mac_wait.") }
        guard !cloud else { throw DoError("A cloud agent can't move secrets. Use mac_point so the person can.") }
        guard access == .use else { throw DoError("The person only let you look at this app. Show them what to do with mac_point instead.") }
        guard request.revision == window.revision, let index = request.secret, window.secrets.indices.contains(index) else { throw DoError("That view is out of date. Read mac_status again.") }
        return (window.secrets[index], secretNodes[index])
    }

    /// Uses up the view and one of the task's steps.
    private func step(_ body: @escaping @MainActor (MacTask) async throws -> Void) throws {
        guard state == .ready else { throw DoError("Wait for the task to be ready. Use mac_wait.") }
        guard access == .use else { throw DoError("The person only let you look at this app. Show them what to do with mac_point instead.") }
        try MacGuard.checkLock()
        guard steps < Self.maxSteps || level != .ask else { throw DoError("This task has used its \(Self.maxSteps) steps. Stop it and ask again if you need more.") }
        steps += 1
        window = nil
        picture = nil
        run(body)
    }

    func act(_ request: BridgeRequest) throws {
        guard state == .ready, let window else { throw DoError("Wait for the task to be ready. Use mac_wait.") }
        guard access == .use else { throw DoError("The person only let you look at this app. Show them what to do with mac_point instead.") }
        try MacGuard.checkLock()
        guard steps < Self.maxSteps || level != .ask else { throw DoError("This task has used its \(Self.maxSteps) steps. Stop it and ask again if you need more.") }
        if let text = request.select {
            guard request.value == nil else { throw DoError("Fill the field or select in it, not both at once.") }
            guard request.revision == window.revision, let index = request.index, window.controls.indices.contains(index) else {
                throw DoError("That view is out of date. Read mac_status again.")
            }
            let field = window.controls[index]
            let node = nodes[index]
            guard field.kind == .fill, !text.isEmpty else { throw DoError("Text can only be selected in a field.") }
            steps += 1
            self.window = nil
            return run { task in try await task.select(text, in: field, node) }
        }
        let control = try window.control(revision: request.revision, index: request.index, value: request.value)
        guard rule(control) != .never else { throw DoError("Paying stays with the person. Show them where with mac_point.") }
        let node = nodes[request.index ?? 0]
        steps += 1
        // One action for each view, whatever comes of it.
        self.window = nil
        run { task in try await task.perform(control, node, value: request.value) }
    }

    /// Does one thing at a time. A step that fails leaves a note and a new view,
    /// so the agent can think again. It is never repeated on its own.
    private func run(_ body: @escaping @MainActor (MacTask) async throws -> Void) {
        // What the last step did says nothing about this one.
        note = ""
        wentWell = false
        change(to: .working)
        work = Task { [weak self] in
            guard let self else { return }
            do {
                try await body(self)
            } catch {
                guard !Task.isCancelled else { return }
                note = error.localizedDescription
                wentWell = false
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
        var tries = 50
        while tries > 0 {
            if frontWindow(root) != nil {
                note = ""
                return
            }
            // macOS may be asking you about this app right now, so it gets a minute.
            if note.isEmpty, MacBlock.blocks(root) {
                note = "macOS hasn't let Eavesy use \(name) yet. If it asks, allow it."
                tries = 300
            }
            tries -= 1
            try await Task.sleep(for: .milliseconds(200))
        }
        if MacBlock.blocks(root) { throw MacBlock.error(name) }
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
                let root = AXUIElementCreateApplication(front.processIdentifier)
                if AXUIElementSetAttributeValue(root, "AXFrontmost" as CFString, kCFBooleanTrue) == .apiDisabled { front.activate() }
            } else if came {
                return
            }
            try await Task.sleep(for: .milliseconds(100))
        }
    }

    /// Or macOS is keeping it from Eavesy, which opening it again wouldn't change.
    private func hasWindow(_ app: NSRunningApplication) -> Bool {
        let root = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetMessagingTimeout(root, 0.5)
        return frontWindow(root) != nil || MacBlock.blocks(root)
    }

    private func frontWindow(_ root: AXUIElement) -> AXUIElement? {
        element(root, "AXFocusedWindow") ?? element(root, "AXMainWindow") ?? (attribute(root, "AXWindows") as? [AXUIElement])?.first
    }

    private func currentWindow() throws -> AXUIElement {
        guard let app, !app.isTerminated else { throw DoError("\(name) quit.") }
        let root = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetMessagingTimeout(root, 0.5)
        guard let front = frontWindow(root) else {
            if MacBlock.blocks(root) { throw MacBlock.error(name) }
            throw DoError("\(name) has no open window. Ask the person to open one.")
        }
        return front
    }

    /// A browser builds a page's tree only once something reads it, and again
    /// after each load. Until then the window looks finished without its page,
    /// so this waits for it. A window with no page at all, like a new tab, is
    /// only waited for the first time.
    private func look(_ range: MacRange = .first, first: Bool = false) async throws {
        try MacGuard.checkLock()
        let front = try currentWindow()
        if range.menus {
            let (view, found) = try await scanMenus(range)
            return show(view, found, of: front, range)
        }
        var (view, found, page) = try await scan(front, range)
        for attempt in 0..<6 {
            let expected = first && page == .none && (opensPages || wokeTree != nil)
            guard page == .loading || expected || (attempt == 0 && range == .first && view.controls.count < 5) else { break }
            try await Task.sleep(for: .milliseconds(600))
            (view, found, page) = try await scan(front, range)
        }
        try Task.checkCancellation()
        show(view, found, of: front, range)
    }

    /// Reads the window right before a step. An older view won't do: anything that
    /// changed since would pass for what the step did. It took 14 to 23 ms in ordinary
    /// windows, and saves about 250. A window that takes long to read isn't worth it,
    /// and neither is a view of another stretch.
    private func readBefore() async throws {
        before = nil
        guard let source, range == .first, readingTook < .milliseconds(150) else { return }
        before = try await scan(source, .first).0
    }

    /// Looks again as soon as what was just done shows and has stopped changing,
    /// or after this long when nothing does.
    private func lookOnceSettled(within limit: Duration) async throws {
        var settling = MacSettling(before: before, limit: limit)
        let start = ContinuousClock.now
        var pause = before == nil ? limit : Duration.milliseconds(80)
        while true {
            try await Task.sleep(for: pause)
            let elapsed = ContinuousClock.now - start
            // Between one window closing and the next one opening there can be none.
            let front: AXUIElement
            do { front = try currentWindow() } catch {
                if elapsed < limit { continue }
                throw error
            }
            let (view, found, page) = try await scan(front, .first)
            // It may take longer to read now. Then it's read less often, but not later than the limit.
            pause = min(max(.milliseconds(80), readingTook), max(.zero, limit - (ContinuousClock.now - start)))
            guard settling.isOver(view, after: elapsed) else { continue }
            if elapsed < limit, page == .loading || found.busy { continue }
            // Still loading, or hardly there yet: that has a wait of its own.
            if page == .loading || view.controls.count < 5 { return try await look() }
            try Task.checkCancellation()
            return show(view, found, of: front, .first)
        }
    }

    /// The elements behind what a view lists.
    private struct Found {
        var controls: [AXUIElement] = []
        var secrets: [AXUIElement] = []
        /// A page in it is still on its way, though some of it shows.
        var busy = false
    }

    private func show(_ view: MacWindow, _ found: Found, of front: AXUIElement, _ range: MacRange) {
        window = view
        waitsForMac = MacGuard.isAsking
        if waitsForMac { note = (note.isEmpty ? "" : note + " ") + "macOS is asking the person for a password, Touch ID or a permission, and takes it only from them. The bar tells them. Wait, then use mac_look." }
        picture = nil
        nodes = found.controls
        secretNodes = found.secrets
        source = front
        self.range = range
    }

    private enum Page { case none, loading, shown }

    /// Whether this app is a browser.
    private lazy var opensPages: Bool = {
        guard let page = URL(string: "https://example.com") else { return false }
        return NSWorkspace.shared.urlsForApplications(toOpen: page).contains { Bundle(url: $0)?.bundleIdentifier == bundle }
    }()

    /// Reads the window top to bottom, leaving out password fields and anything
    /// labelled as a secret.
    private func scan(_ front: AXUIElement, _ range: MacRange) async throws -> (MacWindow, Found, Page) {
        let start = ContinuousClock.now
        defer { readingTook = ContinuousClock.now - start }
        let title = shown(string(front, "AXTitle"), limit: 200)
        var view = MacWindow(title: title, open: level == .full)
        var found = Found()
        var stack = [(node: front, place: "")]
        var seen = 0
        var page = Page.none
        // Reading further, or looking for something, goes through more of it.
        let reach = range.find == nil ? range.part : MacRange.maxPart
        let deadline = Date().addingTimeInterval(TimeInterval(6 * reach))
        // Adds to this part, or starts the next one until it's the one asked for.
        func add(_ change: () -> Void) {
            change()
            guard view.cut, view.part < range.part else { return }
            view = MacWindow(title: title, part: view.part + 1, open: level == .full)
            found = Found()
            change()
        }
        while let (node, outer) = stack.popLast() {
            seen += 1
            if seen % 8 == 0 { await Task.yield(); try Task.checkCancellation() }
            guard seen <= 2500 * reach, Date() < deadline else { view.markCut(); break }
            let role = string(node, "AXRole")
            if var secret = self.secret(node, role: role), range.wants(secret.label) {
                secret.place = outer
                add { if view.add(secret) { found.secrets.append(node) } }
            }
            if level != .full, string(node, "AXSubrole") == "AXSecureTextField" { continue }
            if role == "AXStaticText" || role == "AXHeading" {
                let text = [string(node, "AXValue"), string(node, "AXTitle")].first { !$0.isEmpty } ?? ""
                if level == .full || !MacPolicy.isSecret(text), range.wants(text) { add { view.add(text: shown(text, limit: 500)) } }
            } else if var control = read(node, role: role), range.wants(control.label, control.value) {
                control.place = outer
                mark(&control, node)
                if access == .look {
                    add {
                        view.add(text: control.value.isEmpty ? control.label : control.label + ": " + control.value)
                        // To point at, not to use.
                        if view.add(control) { found.controls.append(node) }
                    }
                } else {
                    add { if view.add(control) { found.controls.append(node) } }
                }
            } else if role == "AXTextArea" {
                // One you can't type into, such as a terminal's. What's newest is at the end.
                let text = Self.text(node)
                if level == .full || !hides(node), !text.isEmpty, range.wants(text) { add { view.add(text: shown(text, limit: 8000, fromEnd: true)) } }
            }
            // Long lists hold every row they have; only the ones on screen count.
            let children = ["AXVisibleRows", "AXChildren"].lazy.compactMap { attribute(node, $0) as? [AXUIElement] }.first { !$0.isEmpty } ?? []
            if role == "AXWebArea", page != .shown { page = children.isEmpty ? .loading : .shown }
            // Not every browser says so. One that doesn't counts as loaded.
            if role == "AXWebArea", attribute(node, "AXLoaded") as? Bool == false { found.busy = true }
            let place = role == "AXWebArea" ? Self.site(attribute(node, "AXURL") as? URL) : outer
            stack.append(contentsOf: children.reversed().map { (node: $0, place: place) })
        }
        return (view, found, page)
    }

    /// Reads the app's own menus without opening them. Menus inside menus are
    /// left out, and so is the one that lists its windows: they name documents
    /// you didn't share.
    private func scanMenus(_ range: MacRange) async throws -> (MacWindow, Found) {
        guard let app, !app.isTerminated else { throw DoError("\(name) quit.") }
        let root = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetMessagingTimeout(root, 0.5)
        guard let bar = element(root, "AXMenuBar"), let menus = attribute(bar, "AXChildren") as? [AXUIElement] else {
            throw DoError("\(name) has no menu bar Eavesy can read.")
        }
        var view = MacWindow(title: name + " menus")
        var found = Found()
        // The first is the Apple menu, which is the Mac's and not the app's.
        for menu in menus.dropFirst() {
            await Task.yield()
            try Task.checkCancellation()
            let title = MacPolicy.plain(string(menu, "AXTitle"), limit: 60)
            guard !title.isEmpty, level == .full || !Self.listsWindows(title), let list = (attribute(menu, "AXChildren") as? [AXUIElement])?.first else { continue }
            for item in attribute(list, "AXChildren") as? [AXUIElement] ?? [] {
                guard (attribute(item, "AXChildren") as? [AXUIElement])?.isEmpty != false, var control = read(item, role: string(item, "AXRole")) else { continue }
                control.menu = title
                if range.wants(control.name), view.add(control) { found.controls.append(item) }
            }
        }
        return (view, found)
    }

    private static func listsWindows(_ menu: String) -> Bool {
        ["window", "windows", "fenster", "fenêtre", "fenêtres", "ventana", "finestra", "janela", "venster", "ウインドウ", "窗口", "視窗", "윈도우"].contains(menu.lowercased())
    }

    /// A page's address as the site a yes belongs to.
    static func site(_ url: URL?) -> String {
        guard let url, ["http", "https"].contains(url.scheme?.lowercased() ?? ""), let host = url.host?.lowercased(), !host.isEmpty else { return MacStanding.unknownPlace }
        return url.port.map { "\(host):\($0)" } ?? host
    }

    /// The site an element is on now, from the page or frame that holds it.
    private static func site(of node: AXUIElement) -> String {
        page(of: node).map { site(attribute($0, "AXURL") as? URL) } ?? ""
    }

    /// Text from an app the way an agent gets it: one plain line with no key in it, unless it
    /// has full access. What Eavesy is holding stays hidden from every agent.
    private func shown(_ text: String, limit: Int, fromEnd: Bool = false) -> String {
        // Before anything is cut: part of a key wouldn't look like one.
        let safe = MacSecrets.shared.hide(text, keys: level != .full)
        return MacPolicy.plain(fromEnd ? String(safe.suffix(limit)) : safe, limit: limit)
    }

    private static let fields: Set<String> = ["AXTextField", "AXTextArea", "AXComboBox"]

    /// A field for a secret, or a key the window shows. Only what it's called
    /// and whether it holds something goes further than here.
    private func secret(_ node: AXUIElement, role: String) -> MacSecretSpot? {
        guard Self.fields.contains(role) || role == "AXStaticText" else { return nil }
        if Self.isSecretField(node) {
            guard attribute(node, "AXEnabled") as? Bool != false else { return nil }
            let label = shown(Self.label(of: node), limit: 100)
            return MacSecretSpot(kind: .field, label: label.isEmpty ? "Password" : label, filled: !Self.text(node).isEmpty)
        }
        let keys = Set(MacPolicy.keys(in: Self.text(node)))
        guard keys.count == 1, let key = keys.first else { return nil }
        return MacSecretSpot(kind: .value, label: MacPolicy.fingerprint(key) ?? "Key", filled: true)
    }

    private static func label(of node: AXUIElement) -> String {
        let label = ["AXTitle", "AXDescription", "AXPlaceholderValue", "AXHelp"].lazy.map { string(node, $0) }.first { !$0.isEmpty } ?? ""
        guard label.isEmpty, let title = element(node, "AXTitleUIElement") else { return label }
        return [string(title, "AXValue"), string(title, "AXTitle")].first { !$0.isEmpty } ?? ""
    }

    /// What an agent can do with this element, if anything.
    private func read(_ node: AXUIElement, role: String) -> MacControl? {
        var fields = Self.fields
        // Chrome's number fields. Elsewhere it's a pair of arrows with no text.
        if role == "AXIncrementor", Self.isInPage(node) { fields.insert(role) }
        guard fields.contains(role) || Self.pressable.contains(role), attribute(node, "AXEnabled") as? Bool != false else { return nil }
        var label = Self.label(of: node)
        let subrole = string(node, "AXSubrole")
        if fields.contains(role) {
            var writable = DarwinBoolean(false)
            guard AXUIElementIsAttributeSettable(node, "AXValue" as CFString, &writable) == .success, writable.boolValue else { return nil }
            let hints = [label, string(node, "AXIdentifier"), string(node, "AXDOMIdentifier"), string(node, "AXHelp"), string(node, "AXPlaceholderValue")]
            guard level == .full || !MacPolicy.isSecret(hints.joined(separator: " ")) else { return nil }
            if label.isEmpty { label = subrole == "AXSearchField" ? "Search" : "Text field" }
            // A password shows as dots, however long it is.
            let value = subrole == "AXSecureTextField" ? (Self.text(node).isEmpty ? "" : "hidden") : Self.text(node)
            return MacControl(kind: .fill, role: role, subrole: subrole, label: shown(label, limit: 100), value: shown(value, limit: valueLimit))
        }
        var actions: CFArray?
        guard AXUIElementCopyActionNames(node, &actions) == .success, (actions as? [String])?.contains(kAXPressAction) == true else { return nil }
        // Eavesy can't ask you about something it can't name.
        guard !label.isEmpty else { return nil }
        // A checkbox's value is a number, a pop-up's is its choice.
        let value = (attribute(node, "AXValue") as? NSNumber).map { $0.intValue == 0 ? "off" : "on" } ?? string(node, "AXValue")
        return MacControl(kind: .press, role: role, subrole: subrole, label: shown(label, limit: 100), value: shown(value, limit: 100),
                          address: role == "AXLink" ? attribute(node, "AXURL") as? URL : nil)
    }

    /// What a field holds. A number field can answer with a number.
    private static func text(_ node: AXUIElement) -> String {
        (attribute(node, "AXValue") as? NSNumber)?.stringValue ?? string(node, "AXValue")
    }

    private static let pressable: Set<String> = [
        "AXButton", "AXLink", "AXCheckBox", "AXRadioButton", "AXPopUpButton", "AXMenuButton", "AXMenuItem", "AXTab", "AXDisclosureTriangle", "AXCell",
    ]

    /// Selects text in a field, so that a press after it, such as Bold, is for that text alone.
    private func select(_ text: String, in field: MacControl, _ node: AXUIElement) async throws {
        try await waitWhileYouWork()
        guard let source, CFEqual(try currentWindow(), source), Self.site(of: node) == field.place else {
            throw DoError("The window changed, so nothing was done. Look at the new view.")
        }
        guard !hides(node) else { throw Self.inSecret }
        guard let range = MacField.range(of: text, in: Self.text(node)) else {
            throw DoError("“\(field.name)” doesn't have that text exactly once, so nothing was selected.")
        }
        var wanted = CFRange(location: range.location, length: range.length)
        guard let place = AXValueCreate(.cfRange, &wanted), AXUIElementSetAttributeValue(node, "AXSelectedTextRange" as CFString, place) == .success else {
            throw DoError("\(name) didn't let Eavesy select text there.")
        }
        wentWell = try await settles { string(node, "AXSelectedText") == text }
        selected = wentWell ? (node, text, steps) : nil
        note = wentWell ? "Selected that text in “\(field.name)”. The next press is for it." : "Selected something in “\(field.name)”, but \(name) doesn't confirm it. Check it."
        try await look(self.range)
    }

    private var jots: Bool { MacPolicy.jotters.contains(bundle.lowercased()) }

    /// The address of the page a browser's window shows.
    private static func shownPage(in window: AXUIElement) -> URL? {
        var queue = [window]
        var seen = 0
        while seen < queue.count, seen < 400 {
            let here = queue[seen]
            seen += 1
            if string(here, "AXRole") == "AXWebArea" { return attribute(here, "AXURL") as? URL }
            queue.append(contentsOf: attribute(here, "AXChildren") as? [AXUIElement] ?? [])
        }
        return nil
    }

    /// Adds what only this task can tell about a control.
    private func mark(_ control: inout MacControl, _ node: AXUIElement) {
        control.calculates = bundle == MacPolicy.calculator
        control.jotted = jots
        guard control.kind == .fill, !control.value.isEmpty else { return }
        if opensPages, control.role == "AXTextField", MacPolicy.isAddressBar(identifier: string(node, "AXIdentifier"), label: control.label), !Self.isInPage(node) {
            control.showsAddress = MacPolicy.isAddress(Self.text(node), of: element(node, "AXWindow").flatMap(Self.shownPage))
        }
        guard let mine = written.last(where: { CFEqual($0.node, node) }) else { return }
        control.ownText = MacField.holds(mine.text, Self.text(node))
    }

    /// Asks you about a step on a control, if this agent has to. True when you were asked.
    @discardableResult
    private func agree(to control: MacControl, _ node: AXUIElement, step: String? = nil) async throws -> Bool {
        // OK or Confirm says nothing about what it does, so what's around it has to.
        let near = level == .bigSteps && control.kind == .press && MacPolicy.isUnclear(control.label) ? try await paysAround(node) : false
        // A name in a script Eavesy has no words in could say anything too.
        let isUnread = level == .bigSteps && control.kind == .press && MacStanding.isUnread(control.name)
        guard near || rule(control) == .ask || (isUnread && !allowsUnnamed), !MacStanding.covers(control, in: allowed) else { return false }
        let standing = near || isUnread ? nil : MacStanding(control)
        let place = Self.on(control.place)
        let every = isUnread ? (near || rule(control) == .ask ? nil : unnamedClicks) : standing.map { _ in "“\(control.name)”" + place }
        if try await approve(step ?? "Press “\(control.name)”\(place)", every: every) == .task {
            if isUnread { allowsUnnamed = true } else if let standing { allowed.insert(standing) }
        }
        return true
    }

    private func perform(_ shown: MacControl, _ node: AXUIElement, value: String?) async throws {
        var control = shown
        // A yes belongs to the site it was given on, so this reads it again.
        control.place = Self.site(of: node)
        // Writing on after what's there loses none of it.
        let adds = value.map { MacField.adds($0, to: Self.text(node)) } ?? false
        let replaces = value.map { "Replace the text in “\(control.name)”\(Self.on(control.place)):\n\(Self.shortened(control.value))\n\nWith:\n\($0)" }
        let approved = adds ? false : try await agree(to: control, node, step: replaces)
        try await waitWhileYouWork()
        try MacGuard.checkLock()
        if value == nil { try await readBefore() }
        guard Self.site(of: node) == control.place else { throw DoError("The page changed, so nothing was done. Look at the new view.") }
        // It has to be the same thing in the same window as the one that was
        // shown to the agent, and to you.
        guard let source, CFEqual(try currentWindow(), source), var now = read(node, role: string(node, "AXRole")) else {
            throw DoError("The window changed, so nothing was done. Look at the new view.")
        }
        now.place = control.place
        now.menu = control.menu
        mark(&now, node)
        guard now == control else {
            throw DoError("The window changed, so nothing was done. Look at the new view.")
        }
        if let value {
            // What's there is cut short in a view, so this looks at all of it again.
            guard approved || rule(now) == .run || MacField.adds(value, to: Self.text(node)) else {
                throw DoError("The field changed, so nothing was done. Look at the new view.")
            }
            wentWell = try await type(value, into: node)
            written.removeAll { CFEqual($0.node, node) }
            // Only when all of it is the agent's. What you wrote stays yours.
            if wentWell, !adds || shown.ownText { written.append((node, value)) }
            note = wentWell
                ? "Typed into “\(control.name)”."
                : "Typed into “\(control.name)”, but the field shows something else. Check it."
            did("Typed")
        } else {
            let status: AXError
            if MacPolicy.restyles(control), !Self.isInPage(node), let app {
                status = try await MacFront.press(node, app: app, window: source, spare: try await spareField(in: source))
            } else { status = AXUIElementPerformAction(node, kAXPressAction as CFString) }
            // A press that opens a dialog can answer late.
            guard status == .success || status == .cannotComplete else { throw DoError("\(name) didn't take the press.") }
            wentWell = status == .success
            note = wentWell ? "Pressed “\(control.name)”. Check the view for what it did." : "Pressed “\(control.name)”, but \(name) didn't confirm it. Check the view and don't repeat it."
            did("Clicked or pressed something")
            return try await lookOnceSettled(within: .milliseconds(700))
        }
        // Typing leaves the window as it was, so the agent keeps its place.
        try await look(range)
    }

    private func move(down: Bool, from node: AXUIElement?, edge: AXUIElement?, more: Bool) async throws {
        try await waitWhileYouWork()
        try await readBefore()
        guard let source, CFEqual(try currentWindow(), source) else { throw DoError("The window changed, so nothing was done. Look at the new view.") }
        let action = down ? "AXScrollDownByPage" : "AXScrollUpByPage"
        note = "Scrolled \(down ? "down" : "up")."
        wentWell = true
        if let area = try await scroller(action, around: node, in: source) {
            switch Self.turnPage(of: area, down: down) {
            case .moved: break
            case .atEnd: (note, wentWell) = (Self.stuck(down), false)
            case .noBar:
                guard AXUIElementPerformAction(area, action as CFString) == .success else { throw DoError("\(name) didn't scroll.") }
            }
        } else if let edge, Self.can("AXScrollToVisible", edge) {
            // Chrome has no scroll areas, but brings what you name into view,
            // which also makes a page that loads as you scroll load more.
            let before = Self.frame(edge)
            guard AXUIElementPerformAction(edge, "AXScrollToVisible" as CFString) == .success else { throw DoError("\(name) didn't scroll.") }
            try await Task.sleep(for: .milliseconds(500))
            // Go on from where it got to: the first part would aim at the same control again.
            let next = range.scrolled(down: down, more: more)
            if next == range, let before, before == Self.frame(edge) {
                (note, wentWell) = (Self.stuck(down), false)
            }
            return try await look(next)
        } else {
            throw DoError("Eavesy found nothing to scroll here. Read further with part, or look for something with find.")
        }
        try await lookOnceSettled(within: .milliseconds(500))
    }

    private static func known(_ place: String) -> Bool { !place.isEmpty && place != MacStanding.unknownPlace }
    private static func on(_ place: String) -> String { known(place) ? " on " + place : "" }

    // MARK: Showing you, and secrets

    /// How long a step waits for you.
    private static let patience: TimeInterval = 30 * 60

    private func show(_ guide: MacGuide, at target: MacTarget) async throws {
        guard let app, let source, CFEqual(try currentWindow(), source) else { throw DoError("The window changed, so nothing was shown. Look at the new view.") }
        if case .node(let node) = target, Self.can("AXScrollToVisible", node) {
            AXUIElementPerformAction(node, "AXScrollToVisible" as CFString)
            try await Task.sleep(for: .milliseconds(400))
        }
        guard Self.frame(of: target, in: source) != nil else { throw DoError("That can't be pointed at. Look at the window again.") }
        let field: AXUIElement? = if case .node(let node) = target { node } else { nil }
        let start = field.map(Self.text) ?? ""
        let copies = NSPasteboard.general.changeCount
        guided = nil
        showNow = false
        let page = field.flatMap { Self.page(of: $0) }
        var looks = 0
        var samePage = true
        /// Puts the arrow where the thing is now. False when you can't see it there.
        func aim(_ frame: CGRect?) -> Bool {
            guard let frame, let window = Self.frame(source) else { return false }
            let middle = CGPoint(x: frame.midX, y: frame.midY)
            guard window.contains(middle), MacFront.isShowing(middle, of: app.processIdentifier) else { return false }
            if app.isActive, let front = try? currentWindow(), !CFEqual(front, source) { return false }
            // A tab you left can still say where its things were. Asking what's
            // there takes a while, so not every time.
            if let page, looks % 4 == 0, let there = try? hit(middle), let now = Self.page(of: there) { samePage = CFEqual(now, page) }
            looks += 1
            guard samePage else { return false }
            return pointer.show(guide, from: agent, at: frame) { [weak self] in self?.answer($0) }
        }
        pointer.start()
        defer {
            pointer.stop()
            showsTheWay = false
        }
        if guide.until == .copied {
            asksForACopy = true
            copying("start")
        }
        defer { stopAskingForACopy() }
        // First, so the bar doesn't come up for a moment when the arrow can.
        showsTheWay = aim(Self.frame(of: target, in: source))
        change(to: .pointing(guide))
        did("Showed you a step to do yourself")
        var forward = app.isActive
        var missing = 0
        var last = start
        var still = 0
        let deadline = Date().addingTimeInterval(Self.patience)
        while Date() < deadline {
            try await Task.sleep(for: .milliseconds(150))
            guard !app.isTerminated else { throw DoError("\(name) quit.") }
            // Comes forward once, when you pause, so it takes nothing from under your hands.
            if showNow, case .node(let node) = target, Self.can("AXScrollToVisible", node) { AXUIElementPerformAction(node, "AXScrollToVisible" as CFString) }
            if showNow || (!forward && MacFront.idle >= 1.5) {
                MacFront.show(app, source)
                forward = true
                showNow = false
            }
            let frame = Self.frame(of: target, in: source)
            missing = frame == nil ? missing + 1 : 0
            let up = aim(frame)
            if !up { pointer.hide() }
            if up != showsTheWay {
                showsTheWay = up
                onChange?()
            }
            if let guided {
                return try await wrapUp(guided == .skip
                    ? "The person skipped this step: “\(guide.note)”. Don't show it again unless they ask."
                    : "The person says it's done. Check the view.", did: guided == .done)
            }
            switch guide.until {
            case .press where pointer.pressed:
                // Time for the press to do something.
                try await Task.sleep(for: .milliseconds(600))
                return try await wrapUp("The person clicked it. Check the view for what it did.")
            case .copied where NSPasteboard.general.changeCount != copies:
                return try await wrapUp("The person copied something. You can't read it. Show them where it goes.")
            case .filled:
                // Done once it has stopped changing.
                let now = field.map(Self.text) ?? ""
                still = now == last ? still + 1 : 0
                last = now
                if now != start, !now.isEmpty, still >= 10 { return try await wrapUp("The person filled it in.") }
            default: break
            }
            if missing >= 20 { return try await wrapUp("What you pointed at is gone, so the person may have done it. Check the view.", did: false) }
        }
        throw DoError("Nobody did this in half an hour: \(guide.note)")
    }

    /// The clipboard history leaves out what an arrow asks you to copy, usually
    /// a key: every copy until this, and the one that's there now.
    private func stopAskingForACopy() {
        guard asksForACopy else { return }
        asksForACopy = false
        copying("\(NSPasteboard.general.changeCount)")
    }

    private func wrapUp(_ outcome: String, did: Bool = true) async throws {
        stopAskingForACopy()
        pointer.stop()
        showsTheWay = false
        note = outcome
        wentWell = did
        change(to: .working)
        try await look()
    }

    /// Where something is now, or nil once it's gone. A spot moves with its window.
    private static func frame(of target: MacTarget, in window: AXUIElement) -> CGRect? {
        switch target {
        case .node(let node): return frame(node)
        case .spot(let point): return frame(window).map { CGRect(x: $0.minX + point.x - 16, y: $0.minY + point.y - 16, width: 32, height: 32) }
        }
    }

    /// Puts a secret in a field. You say yes every time, to exactly what and where.
    private func put(_ held: MacSecrets.Held, into field: MacSecretField, _ node: AXUIElement) async throws {
        let place = Self.site(of: node)
        let site = place == MacStanding.unknownPlace ? " on a page Eavesy can't identify" : Self.on(place)
        let front = Self.isPasswordField(node) ? " \(name) comes to the front for a moment." : ""
        let replaces = field.filled ? " It replaces what's there." : ""
        _ = try await approve("Put \(held.name) from \(held.from) into “\(field.label)”\(site).\(replaces) \(isEavesy ? "The AI" : agent) doesn't see it.\(front)", every: nil)
        try await waitWhileYouWork()
        try MacGuard.checkLock()
        let role = string(node, "AXRole")
        let same: Bool
        switch field {
        case .plain(var before):
            before.place = ""
            var now = read(node, role: role)
            if now != nil { mark(&now!, node) }
            same = now == before
        case .secret(var before):
            before.place = ""
            same = secret(node, role: role) == before
        }
        guard let source, CFEqual(try currentWindow(), source), Self.site(of: node) == place, same else {
            throw DoError("The window changed, so nothing was done. Look at the new view.")
        }
        wentWell = try await type(held.value, into: node)
        note = wentWell
            ? "Put \(held.name) into “\(field.label)”. If the page has a save button, press it next."
            : "Put \(held.name) into “\(field.label)”, but the field shows something else. Ask the person to check it."
        did("Put a password or key in a field")
        try await look()
    }

    // MARK: Pictures, clicks and keys

    @available(macOS 14.0, *)
    private func shoot() async throws {
        if !allowsPictures {
            let title = MacPolicy.plain(string(try currentWindow(), "AXTitle"), limit: 100)
            let which = title.isEmpty ? "the window" : "“\(title)”"
            if try await approve("Send a picture of \(which). It shows everything in that window, private or not.", every: "pictures of the window in front in \(name)", isBig: false) == .task { allowsPictures = true }
        }
        try await look()
        guard let source, let app, let frame = Self.frame(source) else { throw DoError("\(name) has no window to take a picture of.") }
        let taken = try await MacPicture.take(of: app.processIdentifier, title: string(source, "AXTitle"), frame: frame, hiding: secretFrames(in: source))
        try Task.checkCancellation()
        guard CFEqual(try currentWindow(), source), Self.frame(source) == frame else { throw DoError("The window changed while the picture was taken. Try again.") }
        picture = taken
    }

    /// Where password fields and fields labelled as secrets are.
    private func secretFrames(in front: AXUIElement) async throws -> [CGRect] {
        var frames: [CGRect] = []
        try await walk(front, tooBig: "This window is too big for Eavesy to check for secrets, so it took no picture. Use find to read it instead.") { node in
            guard hides(node) || showsSecret(node) else { return true }
            if let frame = Self.frame(node) { frames.append(frame) }
            return false
        }
        return frames
    }

    /// Whether a key, or something Eavesy is holding, can be read there.
    private func showsSecret(_ node: AXUIElement) -> Bool {
        let role = string(node, "AXRole")
        guard Self.fields.contains(role) || ["AXStaticText", "AXHeading"].contains(role) else { return false }
        let text = [string(node, "AXValue"), string(node, "AXTitle")].first { !$0.isEmpty } ?? ""
        return MacSecrets.shared.hide(text, keys: level != .full) != text
    }

    static var inSecret: DoError {
        DoError("The cursor is in a field for a secret, so nothing was done. Use mac_point so the person can fill it in, or press a key in another field by its index.")
    }

    /// Whether the cursor is in a field for a secret, and a text field it could
    /// go to instead. An app in the background doesn't say what has its cursor,
    /// but the field itself does.
    private func cursor(in front: AXUIElement) async throws -> (inSecret: Bool, spare: AXUIElement?) {
        var inSecret = false
        var spare: AXUIElement?
        var spareInPage = false
        do {
            try await walk(front, tooBig: "This window is too big to look through.") { node in
                if Self.isSecretField(node) {
                    if attribute(node, "AXFocused") as? Bool == true { inSecret = true }
                    return false
                }
                // A browser's address bar leaves the page's own cursor where it is.
                if !spareInPage, Self.isPlainField(node) {
                    spareInPage = Self.isInPage(node)
                    if spareInPage || spare == nil { spare = node }
                }
                return true
            }
        } catch is DoError {
            // Too big to be sure. The key itself is checked again in the app.
        }
        return (inSecret, spare)
    }

    /// The text field to go to if a step leaves the cursor in one for a secret. No
    /// step starts while it's in one, unless the agent has full access.
    private func spareField(in front: AXUIElement) async throws -> AXUIElement? {
        let fields = try await cursor(in: front)
        guard level == .full || !fields.inSecret else { throw Self.inSecret }
        return fields.spare
    }

    static func isPlainField(_ node: AXUIElement) -> Bool {
        ["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField"].contains(string(node, "AXRole")) && !isSecretField(node)
    }

    private var unnamedClicks: String { "clicks and drags on things Eavesy can't name in \(name)" }

    private func paysAround(_ node: AXUIElement) async throws -> Bool {
        guard let front = Self.window(of: node) ?? source else { return true }
        return try await nearPaying(in: front, "this")
    }

    /// Looks through the whole window, not just the part the agent was shown,
    /// before a key or a click that could set off something it doesn't name.
    /// Throws if something there pays. True if something is about a payment,
    /// which makes this step one you say yes to each time.
    private func nearPaying(in front: AXUIElement, _ step: String) async throws -> Bool {
        if level == .full { return false }
        var near = false
        try await walk(front, tooBig: "This window is too big for Eavesy to check for payments, so \(step) isn't possible here. Press a control by its index with mac_act instead, or ask the person to do this step.") { node in
            guard var control = read(node, role: string(node, "AXRole")), control.kind == .press else { return true }
            control.jotted = jots
            if level != .ask {
                // Paying is one of the steps it asks for, so here it only needs a yes each time.
                if MacPolicy.step(control) == .never { near = true }
                return true
            }
            guard rule(control) != .never else { throw DoError("Something in this window pays, so \(step) stays with the person.") }
            if MacPolicy.namesPaying(control.label) || MacStanding.leadsToPaying(control.label) { near = true }
            return true
        }
        return near
    }

    /// Goes through everything in a window that could be on screen. `visit`
    /// says whether to go inside.
    private func walk(_ front: AXUIElement, tooBig: String, _ visit: (AXUIElement) throws -> Bool) async throws {
        var stack = [front]
        var seen = 0
        let deadline = Date().addingTimeInterval(10)
        while let node = stack.popLast() {
            seen += 1
            if seen % 8 == 0 { await Task.yield(); try Task.checkCancellation() }
            guard seen <= 12_500, Date() < deadline else { throw DoError(tooBig) }
            guard try visit(node) else { continue }
            let children = attribute(node, "AXChildren") as? [AXUIElement] ?? []
            // Long lists hold every row they have, and each column holds its
            // cells again. Only the rows on screen count, with what's around them.
            if let rows = attribute(node, "AXVisibleRows") as? [AXUIElement], !rows.isEmpty {
                stack.append(contentsOf: rows + children.filter { !["AXRow", "AXColumn"].contains(string($0, "AXRole")) })
            } else {
                stack.append(contentsOf: children)
            }
        }
    }

    private func hides(_ node: AXUIElement) -> Bool { level != .full && Self.isSecretField(node) }

    static func isSecretField(_ node: AXUIElement) -> Bool {
        if string(node, "AXSubrole") == "AXSecureTextField" { return true }
        guard ["AXTextField", "AXTextArea", "AXComboBox"].contains(string(node, "AXRole")) else { return false }
        let title = element(node, "AXTitleUIElement").map { string($0, "AXValue") + " " + string($0, "AXTitle") } ?? ""
        return MacPolicy.isSecret((["AXTitle", "AXDescription", "AXPlaceholderValue", "AXHelp", "AXIdentifier", "AXDOMIdentifier"].map { string(node, $0) } + [title]).joined(separator: " "))
    }

    private static func frame(_ node: AXUIElement) -> CGRect? {
        var point = CGPoint.zero, size = CGSize.zero
        guard let position = attribute(node, "AXPosition"), let extent = attribute(node, "AXSize"),
              CFGetTypeID(position) == AXValueGetTypeID(), CFGetTypeID(extent) == AXValueGetTypeID(),
              AXValueGetValue(position as! AXValue, .cgPoint, &point), AXValueGetValue(extent as! AXValue, .cgSize, &size), size.width > 0, size.height > 0 else { return nil }
        return CGRect(origin: point, size: size)
    }

    private func hit(_ point: CGPoint) throws -> AXUIElement {
        guard let app, !app.isTerminated else { throw DoError("\(name) quit.") }
        var found: AXUIElement?
        let root = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetMessagingTimeout(root, 0.5)
        guard AXUIElementCopyElementAtPosition(root, Float(point.x), Float(point.y), &found) == .success, let found else { throw DoError("Nothing in \(name) is at that spot.") }
        return found
    }

    /// What a spot shows: the control there, or else the words.
    private struct Target {
        let node: AXUIElement
        var control: MacControl?
        var holder: AXUIElement?
        var text = ""
        var place = ""
        var name: String { control?.name ?? text }

        func matches(_ other: Target) -> Bool {
            CFEqual(node, other.node) && control == other.control && text == other.text && place == other.place
        }
    }

    private func target(at point: CGPoint) throws -> Target {
        let node = try hit(point)
        var found = Target(node: node, place: Self.site(of: node))
        var next: AXUIElement? = node
        for _ in 0..<8 {
            guard let here = next else { break }
            let role = string(here, "AXRole")
            guard !hides(here) else { throw DoError("That's a field for a secret. Use mac_point so the person can fill it in.") }
            if ["AXWindow", "AXWebArea"].contains(role) { break }
            if var control = read(here, role: role) {
                control.place = found.place
                mark(&control, here)
                guard rule(control) != .never else { throw DoError("Paying stays with the person. Show them where with mac_point.") }
                found.control = control
                found.holder = here
                return found
            }
            if found.text.isEmpty { found.text = shown(["AXTitle", "AXDescription", "AXValue"].lazy.map { string(here, $0) }.first { !$0.isEmpty } ?? "", limit: 100) }
            next = element(here, "AXParent")
        }
        return found
    }

    /// The window an element is in.
    private static func window(of node: AXUIElement) -> AXUIElement? {
        var next: AXUIElement? = node
        for _ in 0..<100 {
            guard let here = next else { return nil }
            if string(here, "AXRole") == "AXWindow" { return here }
            next = element(here, "AXWindow") ?? element(here, "AXParent")
        }
        return nil
    }

    /// Makes sure a spot is in the window, and is what it was when you were asked.
    private func same(_ was: Target, at point: CGPoint, in frame: CGRect) throws {
        guard let source, CFEqual(try currentWindow(), source), Self.frame(source) == frame, try target(at: point).matches(was) else {
            throw DoError("The window changed, so nothing was done. Take a new picture.")
        }
    }

    /// Presses what's at a spot by name when it has one and a plain click will do,
    /// under the usual rules. Anything else takes the real pointer, and you see where
    /// it lands first.
    private func click(_ point: CGPoint, _ gesture: MacGesture, spot: NSImage?, in frame: CGRect) async throws {
        let there = try target(at: point)
        if let control = there.control, let holder = there.holder {
            if case .type = gesture {
                throw DoError(control.kind == .fill ? "That's the field “\(control.name)”. Type into it with mac_act." : "That's “\(control.name)”, which doesn't take text.")
            }
            if gesture == .click {
                guard control.kind == .press else { throw DoError("That's the field “\(control.name)”. Type into it with mac_act.") }
                return try await perform(control, holder, value: nil)
            }
        }
        guard let front = source else { throw DoError("The window changed, so nothing was done. Take a new picture.") }
        let what = "a \(gesture.verb.lowercased()) on a spot that isn't a control"
        var near = false
        if there.control == nil { near = try await nearPaying(in: front, what) }

        let named = !there.name.isEmpty
        let on = named ? "“\(there.name)”" : "the marked spot"
        var asked = MacControl(kind: .press, role: gesture.role, subrole: "", label: there.name, value: "", address: there.control?.address)
        var step = "\(gesture.verb) \(on)"
        // A spot with no name could be anything, so you see each one. So could a
        // place to type that no field describes.
        var repeats = named && !near
        switch gesture {
        case .click, .double: break
        case .type(let text):
            repeats = false
            step += "\(Self.on(there.place)) and type:\n\(text)"
        case .right(nil): step = "Open the right-click menu on \(on)"
        case .right(let item?):
            step = "Choose “\(item)” in the right-click menu on \(on)"
            // Judged by the item, and good only for that item on this thing.
            asked = MacControl(kind: .press, role: "AXMenuItem", subrole: "", label: item, value: "", menu: "Right-click " + on)
        }
        asked.place = there.place
        asked.jotted = jots
        guard rule(asked) != .never else { throw DoError("Paying stays with the person. Show them where with mac_point.") }
        if case .type = gesture { step += "\n\n" } else { step += Self.on(there.place) + ". " }
        let standing = repeats ? MacStanding(asked) : nil
        var isBig = near || rule(asked) == .ask
        // A line break presses Return, which sends in many places.
        if case .type(let text) = gesture, text.contains("\n") { isBig = true }
        // Nothing says what this does, such as a Send button that's only a picture. You can
        // say yes to these for the task, unless something there pays.
        var isUnnamed = false
        switch gesture {
        case .click, .double: isUnnamed = level == .bigSteps && (!named || MacPolicy.isUnclear(there.name))
        case .right(let item?): isUnnamed = level == .bigSteps && MacStanding.isUnread(item)
        case .type, .right: break
        }
        if isUnnamed, !allowsUnnamed { isBig = true }
        // Offered only where a yes to it would have saved this question.
        let unnamed = isUnnamed && !near && rule(asked) != .ask ? unnamedClicks : nil
        if !(standing.map(allowed.contains) ?? false) {
            self.spot = spot
            defer { self.spot = nil }
            if try await approve("\(step)\(name) comes to the front for a moment.", every: isUnnamed ? unnamed : standing.map { $0.phrase + Self.on(there.place) }, isBig: isBig) == .task {
                if isUnnamed { allowsUnnamed = true } else if let standing { allowed.insert(standing) }
            }
            // The window may have changed while you decided.
            if there.control == nil { _ = try await nearPaying(in: front, what) }
        }
        try await readBefore()
        guard let app, let source else { throw DoError("The window changed, so nothing was done. Take a new picture.") }
        try same(there, at: point, in: frame)
        let spare = try await spareField(in: source)
        let still = { try self.same(there, at: point, in: frame) }
        switch gesture {
        case .click, .double:
            try await MacFront.click(point, twice: gesture == .double, app: app, window: source, spare: spare, still: still)
            wentWell = true
            note = "\(gesture == .double ? "Double-clicked" : "Clicked")\(named ? " " + on : ""). Check the view for what it did."
            did("Clicked or pressed something")
        case .type(let text):
            try await MacFront.type(text, at: point, anywhere: level == .full, app: app, window: source, spare: spare, still: still) { try self.checkCursor(on: there.place) }
            wentWell = true
            note = "Typed at that spot. Take a picture to check it."
            did("Typed")
        case .right(let item):
            try await MacFront.menu(at: point, app: app, window: source, spare: spare, still: still) { menu in note = try self.choose(item, from: menu) }
            did("Clicked or pressed something")
        }
        try await lookOnceSettled(within: .milliseconds(500))
    }

    /// Reads a menu that's open, or presses the one item in it that you agreed to.
    private func choose(_ item: String?, from menu: AXUIElement?) throws -> String {
        guard let menu else {
            guard item == nil else { throw DoError("No menu came up that Eavesy can read, so nothing was chosen. Check the view.") }
            return "Right-clicked, but no menu came up that Eavesy can read. The page may have its own: check the view."
        }
        let items = (attribute(menu, "AXChildren") as? [AXUIElement] ?? []).prefix(100).compactMap { node -> (node: AXUIElement, control: MacControl)? in
            guard (attribute(node, "AXChildren") as? [AXUIElement])?.isEmpty != false, let control = read(node, role: string(node, "AXRole")), level == .full || !MacPolicy.isSecret(control.label) else { return nil }
            return (node, control)
        }
        guard let item else {
            guard !items.isEmpty else { return "The right-click menu has nothing Eavesy can choose." }
            wentWell = true
            return "The right-click menu has: " + items.prefix(40).map { "“\($0.control.label)”" }.joined(separator: ", ") + ". To choose one, right-click there again with item."
        }
        let wanted = items.filter { $0.control.label == item }
        guard wanted.count == 1 else { throw DoError(wanted.isEmpty ? "“\(item)” isn't in that menu, so nothing was chosen." : "That menu has more than one “\(item)”, so nothing was chosen.") }
        let status = AXUIElementPerformAction(wanted[0].node, kAXPressAction as CFString)
        guard status == .success || status == .cannotComplete else { throw DoError("\(name) didn't take the press.") }
        wentWell = status == .success
        return "Chose “\(item)”. Check the view for what it did."
    }

    /// Where keys go now has to be this app's window, on the same site, and not a
    /// place for a secret.
    private func checkCursor(on place: String) throws {
        guard let app, let source, CFEqual(try currentWindow(), source) else { throw DoError("The window changed, so typing stopped. Check the view.") }
        let root = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetMessagingTimeout(root, 0.5)
        // A canvas may not say it has the cursor.
        guard let cursor = element(root, "AXFocusedUIElement") else { return }
        guard !hides(cursor) else { throw DoError("The cursor is in a field for a secret. Use mac_point so the person can fill it in.") }
        guard Self.site(of: cursor) == place else { throw DoError("The cursor went somewhere else, so typing stopped. Check the view.") }
    }

    private func drag(_ start: CGPoint, to end: CGPoint, spot: NSImage?, in frame: CGRect) async throws {
        guard let front = source else { throw DoError("The window changed, so nothing was done. Take a new picture.") }
        let from = try target(at: start), onto = try target(at: end)
        for end in [from, onto] {
            guard let holder = Self.window(of: end.node), CFEqual(holder, front) else { throw DoError("Both ends of a drag have to be in the window in the picture.") }
        }
        let near = try await nearPaying(in: front, "a drag")
        // Within one thing, such as a text, each drag selects or moves something else.
        let named = !from.name.isEmpty && !onto.name.isEmpty && !CFEqual(from.node, onto.node)
        var asked = MacControl(kind: .press, role: "drag", subrole: "", label: "\(from.name) → \(onto.name)", value: "")
        // Between two sites, a yes to one can't speak for the other.
        asked.place = from.place == onto.place ? from.place : MacStanding.unknownPlace
        guard rule(asked) != .never else { throw DoError("Paying stays with the person. Show them where with mac_point.") }
        let standing = named && !near ? MacStanding(asked) : nil
        // What's dragged, or what it's dropped on, may say nothing, such as a bin that's only a picture.
        let isUnnamed = level == .bigSteps && [from, onto].contains { MacPolicy.isUnclear($0.name) }
        // Offered only where a yes to it would have saved this question.
        let unnamed = isUnnamed && !near && rule(asked) != .ask ? unnamedClicks : nil
        if !(standing.map(allowed.contains) ?? false) {
            self.spot = spot
            defer { self.spot = nil }
            let what = from.name.isEmpty ? "Drag from the ring" : "Drag “\(from.name)”"
            let to = onto.name.isEmpty ? "to the dot" : "onto “\(onto.name)”"
            if try await approve("\(what) \(to)\(Self.on(from.place)). \(name) comes to the front for a moment.", every: isUnnamed ? unnamed : standing.map { $0.phrase + Self.on(from.place) }, isBig: near || rule(asked) == .ask || (isUnnamed && !allowsUnnamed)) == .task {
                if isUnnamed { allowsUnnamed = true } else if let standing { allowed.insert(standing) }
            }
            _ = try await nearPaying(in: front, "a drag")
        }
        guard let app else { throw DoError("\(name) quit.") }
        let still = {
            try self.same(from, at: start, in: frame)
            try self.same(onto, at: end, in: frame)
        }
        let spare = try await spareField(in: front)
        try await readBefore()
        try still()
        try await MacFront.drag(start, to: end, app: app, window: front, spare: spare, still: still)
        wentWell = true
        note = "Dragged. Check the view for what it did."
        did("Clicked or pressed something")
        try await lookOnceSettled(within: .milliseconds(500))
    }

    /// What the agent is called when its program can't be told.
    static let unnamed = "A local agent"
    static let unnamedCloud = "A cloud agent"

    /// Presses the menu command a shortcut stands for, by its name. The few that pages
    /// take without a menu are pressed as keys, and only go to this app.
    private func press(_ shortcut: MacShortcut) async throws {
        let anywhere = shortcut.worksInPages || level == .full
        let behind = try await command(shortcut)
        if let (control, node) = behind.command { return try await perform(control, node, value: nil) }
        guard let app, let front = source else { throw DoError("The window changed, so nothing was done. Look at the new view.") }
        let root = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetMessagingTimeout(root, 0.5)
        // What was just selected is what it's for, and the cursor can still be elsewhere,
        // such as in the list of notes. Going to a one-line field would select all of it.
        let chosen = selected.flatMap { shortcut.worksInPages && $0.step == steps - 1 && string($0.node, "AXRole") == "AXTextArea" ? $0 : nil }
        var cursor = chosen?.node ?? (anywhere ? element(root, "AXFocusedUIElement") : nil)
        if cursor == nil, anywhere || behind.isOff {
            // Behind another app, commands such as Undo say they're off, and some apps
            // don't say what has their cursor. In front it takes up to a second or so.
            var found: (MacControl, AXUIElement)?
            try await MacFront.glance(app, front, spare: try await spareField(in: front)) {
                for _ in 0..<15 {
                    found = try await self.command(shortcut).command
                    if anywhere { cursor = element(root, "AXFocusedUIElement") }
                    if found != nil || cursor != nil { return }
                    try await Task.sleep(for: .milliseconds(100))
                }
            }
            if let (shown, node) = found {
                var control = shown
                control.place = Self.site(of: node)
                mark(&control, node)
                return try await command(control, node, in: app, front)
            }
        }
        guard anywhere else { throw DoError("No menu command in \(name) has \(shortcut.name) and works right now, so nothing was pressed. Use a control or a menu command instead.") }
        guard let cursor else { throw DoError("Eavesy can't tell where the cursor is, so nothing was pressed. Click there first.") }
        guard !hides(cursor) else { throw DoError("The cursor is in a field for a secret. Use mac_point so the person can do this.") }
        var control = MacControl(kind: .press, role: "key", subrole: "", label: shortcut.name, value: "")
        control.place = Self.site(of: cursor)
        // This one sends, in most places that take it.
        let sends = shortcut.key == "return"
        if sends { _ = try await nearPaying(in: front, shortcut.name) }
        let standing = sends ? nil : MacStanding(control)
        if !(standing.map(allowed.contains) ?? false) {
            let step = "Press \(shortcut.name)\(sends ? ", which often sends what's written" : "")\(Self.on(control.place)). \(name) comes to the front for a moment."
            if try await approve(step, every: standing.map { $0.phrase + Self.on(control.place) }, isBig: sends) == .task, let standing { allowed.insert(standing) }
            if sends { _ = try await nearPaying(in: front, shortcut.name) }
        }
        try await readBefore()
        func stillSelected() throws {
            guard let chosen, string(chosen.node, "AXSelectedText") != chosen.text else { return }
            throw DoError("The text isn't selected any more, so nothing was pressed. Select it again.")
        }
        try stillSelected()
        try await MacFront.press(shortcut, anywhere: level == .full, app: app, window: front, spare: try await spareField(in: front), focusing: chosen?.node) {
            var now = element(root, "AXFocusedUIElement")
            for _ in 0..<5 where now == nil || (chosen != nil && !CFEqual(now, cursor)) {
                try await Task.sleep(for: .milliseconds(100))
                now = element(root, "AXFocusedUIElement")
            }
            try stillSelected()
            guard CFEqual(try self.currentWindow(), front), let now, CFEqual(now, cursor), Self.site(of: now) == control.place else {
                throw DoError("The cursor moved, so nothing was pressed. Look at the new view.")
            }
        }
        wentWell = true
        note = "Pressed \(shortcut.name). Check the view for what it did."
        did("Clicked or pressed something")
        try await lookOnceSettled(within: .milliseconds(700))
    }

    /// Runs a menu command that only works with its app in front.
    private func command(_ control: MacControl, _ node: AXUIElement, in app: NSRunningApplication, _ front: AXUIElement) async throws {
        guard rule(control) != .never else { throw DoError("Paying stays with the person. Show them where with mac_point.") }
        try await agree(to: control, node, step: "Press “\(control.name)”\(Self.on(control.place)). \(name) comes to the front for a moment.")
        try MacGuard.checkLock()
        try await readBefore()
        let status = try await MacFront.press(node, app: app, window: front, spare: try await spareField(in: front)) {
            // It takes a moment to say that it works, and its name has to be the one you saw.
            for _ in 0..<15 {
                guard CFEqual(try self.currentWindow(), front) else { break }
                if var now = self.read(node, role: "AXMenuItem") {
                    now.place = control.place
                    now.menu = control.menu
                    self.mark(&now, node)
                    if now == control { return }
                }
                try await Task.sleep(for: .milliseconds(100))
            }
            throw DoError("The menu changed, so nothing was pressed. Look at the new view.")
        }
        // A press that opens a dialog can answer late.
        guard status == .success || status == .cannotComplete else { throw DoError("\(name) didn't take the press.") }
        wentWell = status == .success
        note = wentWell ? "Pressed “\(control.name)”. Check the view for what it did." : "Pressed “\(control.name)”, but \(name) didn't confirm it. Check the view and don't repeat it."
        did("Clicked or pressed something")
        try await lookOnceSettled(within: .milliseconds(700))
    }

    /// The menu command with this shortcut, or whether there is one that's off now. The
    /// Apple menu and the app's own come first and are left out: they quit, hide and run
    /// other apps' services. So is the one that lists windows.
    private func command(_ shortcut: MacShortcut) async throws -> (command: (MacControl, AXUIElement)?, isOff: Bool) {
        guard let app, !app.isTerminated else { throw DoError("\(name) quit.") }
        let root = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetMessagingTimeout(root, 0.5)
        guard let bar = element(root, "AXMenuBar"), let menus = attribute(bar, "AXChildren") as? [AXUIElement] else { return (nil, false) }
        var stack = menus.dropFirst(level == .full ? 1 : 2).reversed().compactMap { menu -> (node: AXUIElement, path: String)? in
            let title = MacPolicy.plain(string(menu, "AXTitle"), limit: 60)
            return title.isEmpty || (level != .full && Self.listsWindows(title)) ? nil : (menu, title)
        }
        var seen = 0
        var isOff = false
        while let (node, path) = stack.popLast() {
            seen += 1
            if seen % 8 == 0 { await Task.yield(); try Task.checkCancellation() }
            guard seen <= 3000 else { break }
            if string(node, "AXRole") == "AXMenuItem", let modifiers = attribute(node, "AXMenuItemCmdModifiers") as? Int,
               shortcut.matches(character: string(node, "AXMenuItemCmdChar"), code: attribute(node, "AXMenuItemCmdVirtualKey") as? Int, modifiers: modifiers) {
                if var control = read(node, role: "AXMenuItem") {
                    control.menu = path
                    return ((control, node), false)
                }
                isOff = true
            }
            for child in (attribute(node, "AXChildren") as? [AXUIElement] ?? []).reversed() {
                // A menu inside this one is named by the item that opens it.
                let title = string(node, "AXRole") == "AXMenuItem" ? MacPolicy.plain(string(node, "AXTitle"), limit: 60) : ""
                stack.append((child, title.isEmpty ? path : path + " → " + title))
            }
        }
        return (nil, isOff)
    }

    private func press(_ key: MacKey, in field: (control: MacControl, node: AXUIElement)?, sites: [String]) async throws {
        let place = field.map { Self.site(of: $0.node) } ?? ""
        let what = "the " + key.name + (field.map { " in “\($0.control.name)”" } ?? "")
        var control = MacControl(kind: .press, role: "key", subrole: "", label: what, value: "")
        control.place = place
        control.jotted = jots
        guard rule(control) != .never else { throw DoError("Paying stays with the person. Show them where with mac_point.") }
        // Return with no field presses whatever button is ready, a different one each time.
        guard let front = source else { throw DoError("The window changed, so nothing was done. Look at the new view.") }
        // The address bar is the browser's own, whatever the page under it sells.
        let opens = key == .enter && (field.map { opensPages && $0.control.role == "AXTextField" && !Self.isInPage($0.node) && MacPolicy.looksUp(address: Self.text($0.node), named: sites) } ?? false)
        // What stands in the address bar and isn't the page's own address has to be typed there for Return to open it.
        let typed = key == .enter && (field.map { opensPages && $0.control.role == "AXTextField" && !Self.isInPage($0.node) && !$0.control.showsAddress
            && MacPolicy.isAddressBar(identifier: string($0.node, "AXIdentifier"), label: $0.control.label) } ?? false)
        let near = key == .enter && !opens ? try await nearPaying(in: front, "Return") : false
        let free = key.onlyMoves || opens || (key == .enter && !near && field.map { MacPolicy.searches($0.control) } ?? false)
        let isBig = near || key == .enter || (key == .delete && field == nil)
        // Delete can take away whatever is selected.
        let standing = near || key == .delete || (key == .enter && field == nil) ? nil : MacStanding(control)
        if !free, !(standing.map(allowed.contains) ?? false) {
            let step = "Press \(what)\(Self.on(place)). \(name) comes to the front for a moment."
            if try await approve(step, every: standing.map { _ in what + Self.on(place) }, isBig: isBig) == .task, let standing { allowed.insert(standing) }
            // The window may have changed while you decided.
            if key == .enter { _ = try await nearPaying(in: front, "Return") }
        }
        try await readBefore()
        guard let app, let source, CFEqual(try currentWindow(), source) else { throw DoError("The window changed, so nothing was done. Look at the new view.") }
        if let field {
            guard Self.site(of: field.node) == place, var now = read(field.node, role: string(field.node, "AXRole")) else { throw DoError("The window changed, so nothing was done. Look at the new view.") }
            now.place = field.control.place
            mark(&now, field.node)
            guard !opens || MacPolicy.looksUp(address: Self.text(field.node), named: sites), now == field.control else { throw DoError("The field changed, so nothing was done. Look at the new view.") }
        }
        let fields = try await cursor(in: source)
        guard field != nil || level == .full || !fields.inSecret else { throw Self.inSecret }
        let secret = try await MacFront.press(key, anywhere: level == .full, app: app, window: source, into: field?.node, holding: typed ? field.map { Self.text($0.node) } : nil, spare: fields.spare)
        wentWell = !secret
        note = "Pressed \(what). " + (!secret ? "Check the view for what it did."
            : level == .full ? "The cursor was then in a password field, so Eavesy moved out of it to give the person their keyboard back. To go on there, pass that field's index."
            : "It led to a field for a secret, so Eavesy moved out of it. Use mac_point so the person can fill it in.")
        did("Clicked or pressed something")
        try await lookOnceSettled(within: .milliseconds(700))
    }

    private static func can(_ action: String, _ node: AXUIElement) -> Bool {
        var actions: CFArray?
        return AXUIElementCopyActionNames(node, &actions) == .success && (actions as? [String])?.contains(action) == true
    }

    /// Whether this area can be moved. Safari's only has a scroll bar to move it with.
    private static func scrolls(_ node: AXUIElement, _ action: String) -> Bool {
        string(node, "AXRole") == "AXScrollArea" && (can(action, node) || element(node, "AXVerticalScrollBar") != nil)
    }

    /// What scrolls around a control, or else the largest thing in the window that does.
    private func scroller(_ action: String, around node: AXUIElement?, in front: AXUIElement) async throws -> AXUIElement? {
        var next = node
        for _ in 0..<100 {
            guard let here = next else { break }
            if Self.scrolls(here, action) { return here }
            next = element(here, "AXParent")
        }
        var best: (area: AXUIElement, size: CGFloat)?
        var queue = [front]
        var seen = 0
        while seen < queue.count, seen < 1500 {
            let here = queue[seen]
            seen += 1
            if seen % 8 == 0 { await Task.yield(); try Task.checkCancellation() }
            if Self.scrolls(here, action) {
                let size = Self.area(here)
                if size > best?.size ?? 0 { best = (here, size) }
            }
            queue.append(contentsOf: attribute(here, "AXChildren") as? [AXUIElement] ?? [])
        }
        return best?.area
    }

    private static func stuck(_ down: Bool) -> String {
        "Nothing moved. This is as far \(down ? "down" : "up") as Eavesy can scroll here."
    }

    private enum Turn { case moved, atEnd, noBar }

    /// Moves a scroll area with its scroll bar. On macOS 27.3 the area's own
    /// page actions go the wrong way and report an error, so they come last.
    private static func turnPage(of area: AXUIElement, down: Bool) -> Turn {
        guard let bar = element(area, "AXVerticalScrollBar"), let value = (attribute(bar, "AXValue") as? NSNumber)?.doubleValue else { return .noBar }
        if value >= 1, down { return .atEnd }
        if value <= 0, !down { return .atEnd }
        let content = (attribute(area, "AXContents") as? [AXUIElement] ?? []).compactMap { frame($0)?.height }.max()
        if let visible = frame(area)?.height, let content,
           let next = MacRange.scrollBar(from: value, down: down, visible: visible, content: content),
           AXUIElementSetAttributeValue(bar, "AXValue" as CFString, next as CFNumber) == .success { return .moved }
        let part = down ? "AXIncrementPage" : "AXDecrementPage"
        guard let press = (attribute(bar, "AXChildren") as? [AXUIElement])?.first(where: { string($0, "AXSubrole") == part }),
              AXUIElementPerformAction(press, "AXPress" as CFString) == .success else { return .noBar }
        return .moved
    }

    private static func area(_ node: AXUIElement) -> CGFloat {
        var size = CGSize.zero
        guard let value = attribute(node, "AXSize"), CFGetTypeID(value) == AXValueGetTypeID(), AXValueGetValue(value as! AXValue, .cgSize, &size) else { return 0 }
        return size.width * size.height
    }

    /// A long value was cut when it was read; say so on the card.
    private static func shortened(_ value: String) -> String { value.count < 200 ? value : value + "… (and more)" }

    /// Puts the text in the field and reads it back. False if the field ended up
    /// with something else, as one that formats what you type does.
    private func type(_ value: String, into node: AXUIElement) async throws -> Bool {
        if Self.isPasswordField(node) {
            guard let app, let source else { throw DoError("The window changed, so nothing was done. Look at the new view.") }
            guard !value.contains(where: \.isNewline) else { throw DoError("It has more than one line, and a password field takes one.") }
            try await MacFront.type(value, app: app, window: source, into: node, spare: cursor(in: source).spare)
            // It only answers with dots, one for each character.
            return try await settles { Self.text(node).count == value.count }
        }
        let before = Self.text(node)
        // Setting all of the text again would lose its formatting, such as a checklist in Notes.
        if !Self.isInPage(node), let more = MacField.addition(of: value, to: before) {
            var end = CFRange(location: more.place, length: 0)
            if let place = AXValueCreate(.cfRange, &end), AXUIElementSetAttributeValue(node, "AXSelectedTextRange" as CFString, place) == .success,
               AXUIElementSetAttributeValue(node, "AXSelectedText" as CFString, more.text as CFString) == .success,
               try await settles({ Self.text(node) != before }) {
                return try await settles { MacField.holds(value, Self.text(node)) }
            }
            guard Self.text(node) == before else { return false }
        }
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
        if try await settles({ MacField.holds(value, Self.text(node)) }) { return true }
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

    private static func isPasswordField(_ node: AXUIElement) -> Bool { string(node, "AXSubrole") == "AXSecureTextField" }

    private static func isInPage(_ node: AXUIElement) -> Bool { page(of: node) != nil }

    /// The page or frame that holds an element, if it's in one.
    private static func page(of node: AXUIElement) -> AXUIElement? {
        var next: AXUIElement? = node
        for _ in 0..<100 {
            guard let here = next else { return nil }
            if string(here, "AXRole") == "AXWebArea" { return here }
            next = element(here, "AXParent")
        }
        return nil
    }

    /// What a yes for the whole task would cover, if this agent can get one.
    func offered(_ every: String?) -> String? { cloud ? nil : every }

    /// `isBig` says whether this is one of the steps an agent asks about at the middle level.
    private func approve(_ step: String, every: String?, isBig: Bool = true) async throws -> Answer {
        if level == .full || level == .bigSteps && !isBig { return .once }
        answer = nil
        change(to: .review(step, every: offered(every)))
        for _ in 0..<6000 {
            try await Task.sleep(for: .milliseconds(100))
            guard let answer else { continue }
            guard answer != .no else { throw DoError("The person said no to: \(step)") }
            change(to: .working)
            return answer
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

}

// MARK: - The agent's side

extension DoWindow {
    func handleMac(_ request: BridgeRequest) throws -> [String: Any] {
        guard !isGuest else { throw DoError("Ask for apps from the Mac itself.") }
        if request.operation == "mac_propose" {
            guard let app = request.app, let goal = request.goal else { throw DoError("Name an app and say what you need it for.") }
            guard macTasks.count < 4 else { throw DoError("Four app requests are open. Finish or stop one first.") }
            guard macTasks.allSatisfy({ $0.id != request.request }), closedJobs[request.request] == nil else { throw DoError("Duplicate request. Check mac_status.") }
            let task = try MacTask(app: app, goal: goal, id: request.request, agent: request.agent, folder: request.folder, cloud: request.cloud ?? false, isEavesy: request.assistant == true,
                                   level: request.level.flatMap(MacLevel.init) ?? .ask, lasts: request.lasts.flatMap(MacLasts.init), stopped: request.stopped == true)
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
                if self?.macTasks.isEmpty == true { MacSecrets.shared.clear() }
                self?.macTasks.filter { $0.name == name }.forEach { $0.takesOver = false }
                self?.updateStatus()
            }
            macTasks.append(task)
            watchIdleApps()
            // You already said which app and what for, so the card would only
            // ask you the same thing again.
            if task.isEavesy, !task.takesOver, let access = request.grant.flatMap(MacAccess.init) { task.allow(access) }
            // You chose this for the agent once, so it isn't asked again.
            if task.needsNoCard { task.allow(.use) }
            updateStatus()
            return ["job": task.id.uuidString, "state": task.status, "next": task.needsYou ? "The person chooses on this Mac. Use mac_wait." : "Use mac_wait."]
        }
        guard let id = request.job else { throw DoError("Which task? Pass its job ID.") }
        guard let task = macTasks.first(where: { $0.id == id }) else {
            guard let how = closedJobs[id] else { throw DoError("Unknown or expired task.") }
            return ["state": how]
        }
        task.touch()
        var copied: [String: Any]?
        switch request.operation {
        case "mac_status", "mac_wait": break
        case "mac_look": try task.refresh(MacRange(part: request.part, find: request.find, menus: request.menus))
        case "mac_scroll": try task.scroll(request)
        case "mac_picture": try task.takePicture()
        case "mac_click": try task.click(request)
        case "mac_type": try task.typeAt(request)
        case "mac_drag": try task.drag(request)
        case "mac_key": try task.press(request)
        case "mac_act": try task.act(request)
        case "mac_point": try task.point(request)
        case "mac_secret_copy": copied = try task.copySecret(request)
        case "mac_secret_paste": try task.pasteSecret(request)
        case "mac_stop":
            task.end("stopped")
            return ["state": "stopped"]
        default: throw DoError("Unknown app request.")
        }
        var result: [String: Any] = ["state": task.status, "app": task.name, "steps": task.steps]
        if let access = task.access { result["access"] = access.rawValue }
        if !task.note.isEmpty { result["note"] = task.note }
        if let copied { result["copied"] = copied }
        if case .pointing = task.state { result["next"] = "The person is being shown what to do. Use mac_wait." }
        if task.state == .ready { result["wentWell"] = task.wentWell }
        if task.state == .ready, let access = task.access, let window = task.window { result["untrustedWindow"] = window.result(access, allowed: task.allowed, at: task.level) }
        if task.state == .ready, let picture = task.picture { result["untrustedPicture"] = picture.result }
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

/// The bar at the top of the screen: plain and neutral, white or near-black with
/// your Mac. The card for Claude and Codex (agents.tsx) looks the same.
enum Bar {
    static let corner: CGFloat = 22
    static let fill = shade(0xFFFFFF, 0x1C1D20)
    static let row = shade(0xF0F1F3, 0x2B2D31)
    static let line = shade(0xE6E8EB, 0x303237)
    static let ink = shade(0x101114, 0xF5F6F7)
    static let quiet = shade(0x60666F, 0xA3A8B1)

    private static func shade(_ light: Int, _ dark: Int) -> Color {
        Color(nsColor: NSColor(name: nil) {
            let rgb = $0.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua ? dark : light
            return NSColor(srgbRed: CGFloat(rgb >> 16 & 0xFF) / 255, green: CGFloat(rgb >> 8 & 0xFF) / 255, blue: CGFloat(rgb & 0xFF) / 255, alpha: 1)
        })
    }
}

/// One answer, as wide as the bar. The first is filled until you point at another.
private struct ChoiceRow: ButtonStyle {
    let index: Int
    @Binding var over: Int?
    @Environment(\.isEnabled) private var enabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label.font(.system(size: 15, weight: .medium)).lineLimit(1).truncationMode(.middle)
            .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 12).padding(.vertical, 9)
            .background((over ?? 0) == index ? Bar.row : .clear, in: RoundedRectangle(cornerRadius: 11))
            .contentShape(Rectangle())
            .opacity(!enabled ? 0.45 : configuration.isPressed ? 0.7 : 1)
            .onHover { inside in
                if inside { over = index } else if over == index { over = nil }
            }
    }
}

struct StopButton: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label.font(.system(size: 14, weight: .semibold)).lineLimit(1).fixedSize().padding(.horizontal, 16).padding(.vertical, 8)
            .background(Bar.row, in: Capsule()).contentShape(Capsule()).opacity(configuration.isPressed ? 0.7 : 1)
    }
}

struct MacTaskRow: View {
    @ObservedObject var task: MacTask
    /// It can come up right where you were about to click, so a yes waits a
    /// moment each time it asks something new.
    @State private var armed = false
    /// The row you're pointing at.
    @State private var over: Int?

    var body: some View {
        Group {
            switch task.state {
            case .proposed: proposed
            case .review(let step, let every): review(step, every: every)
            case .pointing(let guide): pointing(guide)
            case .opening, .ready, .working: working
            }
        }
        .foregroundStyle(Bar.ink)
        .background(Bar.fill, in: RoundedRectangle(cornerRadius: Bar.corner))
        .overlay { RoundedRectangle(cornerRadius: Bar.corner).strokeBorder(Bar.line) }
        .task(id: task.state) {
            armed = false
            over = nil
            try? await Task.sleep(for: .milliseconds(800))
            if !Task.isCancelled { armed = true }
        }
    }

    private var proposed: some View {
        let who = task.agent == MacTask.unnamed ? "a local agent" : task.agent == MacTask.unnamedCloud ? "a cloud agent" : task.agent
        return question(task.stopped ? "Let \(who) carry on in \(task.name)?" : "Let \(who) use \(task.name)?") {
            // Marked as the agent's words: they could claim anything.
            Text(verbatim: task.isEavesy ? task.goal : "It says: " + task.goal).font(.system(size: 14)).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
            if task.cloud { small("It works in the cloud, over your Eavesy account. What it sees in \(task.name) is sent there.") }
            if let folder = task.folder { small("From its session in \(folder)").lineLimit(1) }
            if task.stopped { small("You pressed Stop, so it's asking first.") }
            if task.takesOver { small("Another agent still has \(task.name). Allowing this ends its task.") }
            if !task.note.isEmpty { Text(verbatim: task.note).font(.system(size: 13, weight: .medium)).fixedSize(horizontal: false, vertical: true) }
        } choices: {
            if task.stopped {
                Button("Yes, as before") { Person.confirm("let \(task.agent) carry on") { task.carryOn() } }.buttonStyle(row(0)).disabled(!armed)
            } else {
                Button("Yes, for this task") { Person.confirm("let \(task.agent) use \(task.name)") { task.allow(.use) } }.buttonStyle(row(0)).disabled(!armed)
                if let lasts = task.lasts {
                    Button { Person.confirm("give \(task.agent) full access to your apps") { task.allowEverything() } } label: {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(verbatim: lasts.offer(task.agent))
                            Text("It can use any app without asking: read and send your mail and messages, see your passwords, run commands, change settings and spend money.")
                                .font(.system(size: 13)).foregroundStyle(Bar.quiet).lineLimit(nil).multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
                        }
                    }.buttonStyle(row(1)).disabled(!armed)
                }
                Button("Only let it look") { Person.confirm("let \(task.agent) look at \(task.name)") { task.allow(.look) } }.buttonStyle(row(2)).disabled(!armed)
            }
            Button("No") { task.end("declined") }.buttonStyle(row(3))
        }
    }

    private func review(_ step: String, every: String?) -> some View {
        question("\(task.agent) wants to do this in \(task.name)") {
            // As tall as the step, until it needs to scroll.
            ViewThatFits(in: .vertical) {
                words(step)
                ScrollView { words(step) }
            }.frame(maxHeight: 180)
            if let spot = task.spot {
                Image(nsImage: spot).resizable().scaledToFit().frame(maxHeight: 220).clipShape(RoundedRectangle(cornerRadius: 12))
                    .accessibilityLabel("Where the click lands")
            }
        } choices: {
            Button("Yes") { Person.confirm("let \(task.agent) do this") { task.answer(.once) } }.buttonStyle(row(0)).disabled(!armed)
            if let every {
                Button("Yes, and don't ask again for \(every) in this task") { Person.confirm("let \(task.agent) do this") { task.answer(.task) } }.buttonStyle(row(1)).disabled(!armed)
                    .help("Covers \(every) until this task ends.")
            }
            Button("No") { task.answer(.no) }.buttonStyle(row(2))
            Button("Stop the task") { task.stop() }.buttonStyle(row(3))
        }
    }

    /// Only while what it points at is out of sight.
    private func pointing(_ guide: MacGuide) -> some View {
        question("Your turn in \(task.name)") {
            Text(verbatim: guide.note).font(.system(size: 14)).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
            small("From \(task.agent). " + guide.until.hint)
        } choices: {
            Button("Show me where") { task.showMe() }.buttonStyle(row(0))
            Button("Done") { task.answer(.done) }.buttonStyle(row(1)).disabled(!armed)
            Button("Skip this step") { task.answer(.skip) }.buttonStyle(row(2)).disabled(!armed)
            Button("Stop the task") { task.answer(.stop) }.buttonStyle(row(3))
        }
    }

    private var working: some View {
        HStack(spacing: 10) {
            Text(verbatim: task.waitsForMac ? "macOS needs you to answer its prompt" : task.goal).font(.system(size: 16, weight: .medium)).lineLimit(1).truncationMode(.tail).layoutPriority(1)
            Text(verbatim: task.agent).font(.system(size: 16)).foregroundStyle(Bar.quiet).lineLimit(1).fixedSize()
            Spacer(minLength: 0)
            Button("Stop") { task.stop() }.buttonStyle(StopButton())
        }
        .padding(.leading, 22).padding(.trailing, 10).padding(.vertical, 9)
        .help(detail)
    }

    /// What it has and what you said yes to, for when you point at it.
    private var detail: String {
        [task.access == .look ? "Can look at \(task.name)." : "Using \(task.name).",
         task.standing.isEmpty ? "" : "You said yes for this task to \(task.standing.joined(separator: ", ")).",
         task.note].filter { !$0.isEmpty }.joined(separator: "\n")
    }

    private func question(_ title: String, @ViewBuilder about: () -> some View, @ViewBuilder choices: () -> some View) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            VStack(alignment: .leading, spacing: 6) {
                Text(verbatim: title).font(.system(size: 20, weight: .semibold)).fixedSize(horizontal: false, vertical: true)
                about()
            }.padding(.horizontal, 12)
            VStack(spacing: 2) { choices() }
        }
        .padding(.horizontal, 10).padding(.top, 20).padding(.bottom, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func row(_ index: Int) -> ChoiceRow { ChoiceRow(index: index, over: $over) }

    private func small(_ text: String) -> some View {
        Text(verbatim: text).font(.system(size: 13)).foregroundStyle(Bar.quiet).fixedSize(horizontal: false, vertical: true)
    }

    private func words(_ step: String) -> some View {
        Text(verbatim: step).font(.system(size: 14)).foregroundStyle(Bar.quiet).textSelection(.enabled).fixedSize(horizontal: false, vertical: true).frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// Borderless panels refuse the keyboard unless told otherwise, and selecting
/// text on the card needs it.
final class CardPanel: PersonPanel {
    override var canBecomeKey: Bool { true }
}

/// Shows what an agent is doing in your apps, and what needs your answer, over
/// whatever you're doing and without taking the keyboard from it.
@MainActor final class MacPrompt {
    private static let margin: CGFloat = 6
    /// The widest one of Eavesy's own cards gets. The launcher is wider.
    private static let widest: CGFloat = 620
    private let panel = CardPanel(contentRect: NSRect(x: 0, y: 0, width: 500, height: 56),
                                  styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
    private var shown: UUID?
    private var asking = false
    private var keeper: Task<Void, Never>?

    init() {
        // Above notifications, as the Claude and Codex card is (card.rs): one over a button
        // would take the click meant for it. They stay in Notification Center. And above
        // Eavesy's own search window (LEVEL in spotlight.rs), which can be open under it.
        panel.level = NSWindow.Level(rawValue: 27)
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
        guard shown != task.id || asking != task.needsYou || !panel.isVisible else { return }
        shown = task.id
        asking = task.needsYou
        let host = NSHostingController(rootView: MacTaskRow(task: task).frame(width: asking ? 580 : 500))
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

    /// Top centre, below the card for Claude and Codex when that's up: both can
    /// ask at once, and one must not hide the other.
    private func place(in area: NSRect?) {
        guard let area else { return }
        let origin = Self.origin(for: panel.frame.size, in: area, around: Self.eavesyWindows())
        if panel.frame.origin != origin { panel.setFrameOrigin(origin) }
    }

    static func origin(for size: NSSize, in area: NSRect, around others: [NSRect]) -> NSPoint {
        var frame = NSRect(x: (area.midX - size.width / 2).rounded(), y: area.maxY - size.height - margin, width: size.width, height: size.height)
        for other in others.sorted(by: { $0.maxY > $1.maxY }) where other.intersects(frame) { frame.origin.y = other.minY - size.height - margin }
        guard frame.minY < area.minY else { return frame.origin }
        // No room below: beside them instead.
        let right = others.filter { $0.minX < frame.maxX && $0.maxX > frame.minX }.map(\.maxX).max() ?? area.minX
        return NSPoint(x: min(area.maxX - size.width, right + margin), y: area.maxY - size.height - margin)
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
                  frame.width <= widest else { return nil }
            return NSRect(x: frame.minX, y: top - frame.maxY, width: frame.width, height: frame.height)
        }
    }
}
