import SwiftUI
import WebKit

struct BrowserProposal: Identifiable {
    let id: UUID
    let steps: String
    let plan: DoWorkflow
    let assistant: Bool

    init(_ steps: String, id: UUID = UUID(), assistant: Bool = false) throws {
        self.id = id
        self.assistant = assistant
        guard steps.utf8.count <= 3000, !steps.unicodeScalars.contains(where: {
            CharacterSet.controlCharacters.contains($0) || $0.properties.isBidiControl
        }) else { throw DoError("Use a single line of plain browser steps.") }
        let plan = try DoWorkflow.parse(steps)
        guard plan.browserOnly else { throw DoError("Only browser steps are accepted.") }
        self.steps = steps
        self.plan = plan
    }

    // Show exactly what the parser resolved, including generated search URLs.
    var preview: String {
        plan.steps.map {
            switch $0 {
            case .visit(let url): return "Visit " + url.absoluteString
            case .click(let name): return "Click “" + name + "”"
            case .fill(let name, let value): return "Type " + value + " into " + name
            default: return ""
            }
        }.joined(separator: "\n")
    }
}

struct BridgeRequest: Decodable {
    let request: UUID
    let operation: String
    let steps: String?
    let job: UUID?
    let assistant: Bool?
    /// What your own words to Eavesy already gave it: look or use.
    var grant: String?
    var revision: UUID?
    var index: Int?
    var value: String?
    /// Text to select in a field, instead of filling it.
    var select: String?
    var after: String?
    var app: String?
    var goal: String?
    /// Set by Eavesy from the process that asked, never by the agent.
    var agent: String?
    /// The project folder that process works in.
    var folder: String?
    /// Set by Eavesy when a cloud agent asked, over your Eavesy connection.
    var cloud: Bool?
    var part: Int?
    var find: String?
    var menus: Bool?
    var direction: String?
    var x: Int?
    var y: Int?
    var toX: Int?
    var toY: Int?
    var key: String?
    /// Set by Eavesy: sites you named yourself. Nothing an agent sends reaches it.
    var sites: [String]?
    /// What to tell you, beside what an agent points at.
    var note: String?
    /// How it can tell that you did it.
    var until: String?
    /// One of the window's fields or values an agent isn't shown.
    var secret: Int?
    /// A secret Eavesy is holding for it.
    var held: UUID?
    /// Keys held down with that one.
    var with: [String]?
    /// How to click, and the item to choose from a right-click menu.
    var how: String?
    var item: String?
    /// How much you let this agent do, whether Eavesy will know it again after it quits,
    /// and whether you pressed Stop on it. Set by Eavesy, like `agent`.
    var level: String?
    var lasting: Bool?
    var stopped: Bool?
}

struct ClosedJobs {
    private var entries: [(UUID, String)] = []
    mutating func record(_ id: UUID, _ state: String) {
        entries.removeAll { $0.0 == id }
        entries.append((id, state))
        if entries.count > 64 { entries.removeFirst() }
    }
    subscript(_ id: UUID) -> String? { entries.first { $0.0 == id }?.1 }
}

extension DoWindow {
    func recordClosed(_ id: UUID, _ state: String) {
        closedJobs.record(id, state)
        proposals.removeAll { $0.id == id }
        updateStatus()
    }

    func receive(_ line: String) {
        guard let request = try? JSONDecoder().decode(BridgeRequest.self, from: Data(line.utf8)) else { return }
        if ["browser_wait", "mac_wait"].contains(request.operation), let id = request.job,
           let last = request.after, let result = try? handle(request), result["cursor"] as? String == last {
            // One bounded waiter per job. UI changes flush it immediately.
            if let previous = waiters.updateValue(request, forKey: id) { respond(previous) }
            Task { @MainActor [weak self] in
                try? await Task.sleep(for: .seconds(5))
                guard let self, waiters[id]?.request == request.request else { return }
                waiters[id] = nil
                respond(request)
            }
        } else { respond(request) }
    }

    func flushChanges() {
        for (id, pending) in waiters {
            if let result = try? handle(pending), result["cursor"] as? String == pending.after { continue }
            waiters[id] = nil
            respond(pending)
        }
    }

    func respond(_ request: BridgeRequest) {
        var reply: [String: Any] = ["request": request.request.uuidString]
        do { reply["result"] = try handle(request) }
        catch {
            reply["error"] = error.localizedDescription
            // Only when it's sure that no task is waiting or running under this request.
            if request.operation.hasSuffix("_propose"), !holds(request.request) { reply["started"] = false }
        }
        if let data = try? JSONSerialization.data(withJSONObject: reply) {
            // Eavesy may have quit. This is on the way to exit too, so it mustn't throw.
            try? FileHandle.standardOutput.write(contentsOf: data + Data([10]))
        }
    }

    private func holds(_ id: UUID) -> Bool {
        proposals.contains { $0.id == id } || jobs.contains { $0.id == id } || closedJobs[id] != nil
            || macTasks.contains { $0.id == id } || guests.state(id) != nil
    }

    func handle(_ request: BridgeRequest) throws -> [String: Any] {
        var result = try process(request)
        if request.operation == "mac_status" || request.operation == "mac_wait" {
            let window = result["untrustedWindow"] as? [String: Any]
            let fields: [Any] = [result["state"] ?? "", result["steps"] ?? 0, window?["revision"] ?? ""]
            let cursor = fields.map { String(describing: $0) }.joined(separator: "/")
            // A task that's over has nothing more to wait for.
            if request.operation == "mac_wait", request.after == cursor, result["app"] != nil { return ["cursor": cursor, "unchanged": true] }
            result["cursor"] = cursor
        }
        if request.operation == "browser_status" || request.operation == "browser_wait" {
            let page = result["untrustedPage"] as? [String: Any]
            let fields: [Any] = [result["state"] ?? "", result["step"] ?? 0, result["total"] ?? 0,
                                 page?["revision"] ?? "", result["untrustedUserSharedText"] != nil, result["human"] ?? ""]
            result["cursor"] = fields.map { String(describing: $0) }.joined(separator: "/")
            if request.operation == "browser_wait", request.after == result["cursor"] as? String {
                return ["cursor": request.after ?? "", "unchanged": true]
            }
        }
        return result
    }

    func process(_ request: BridgeRequest) throws -> [String: Any] {
        if request.operation.hasPrefix("mac_") { return try handleMac(request) }
        if request.operation.hasPrefix("virtual_mac_") { return try handleGuest(request) }
        if request.operation == "browser_propose", let steps = request.steps {
            guard proposals.count + guests.pending.count < 4 else { throw DoError("Review existing requests in Do first.") }
            guard !proposals.contains(where: { $0.id == request.request }),
                  !jobs.contains(where: { $0.id == request.request }),
                  closedJobs[request.request] == nil else { throw DoError("Duplicate proposal. Check browser_status.") }
            let proposal = try BrowserProposal(steps, id: request.request, assistant: request.assistant == true)
            proposals.append(proposal)
            updateStatus()
            return ["job": proposal.id.uuidString, "state": "awaiting_user", "next": "Review in the Do menu on this Mac."]
        }
        guard ["browser_status", "browser_stop", "browser_act", "browser_wait", "browser_request_human", "browser_pause", "browser_resume"].contains(request.operation), let id = request.job else {
            throw DoError("Unknown browser request.")
        }
        let stop = request.operation == "browser_stop"
        if proposals.contains(where: { $0.id == id }) {
            if stop { recordClosed(id, "withdrawn") }
            return ["state": stop ? "withdrawn" : "awaiting_user"]
        }
        if let state = closedJobs[id] { return ["state": state] }
        guard let job = jobs.first(where: { $0.id == id && $0.proposal != nil }) else {
            throw DoError("Unknown or expired browser job.")
        }
        if job.proposal?.assistant == false {
            switch request.operation {
            case "browser_request_human":
                guard let question = request.value, AgentControl.plain(question, limit: 400),
                      job.question == nil, !job.runner.cancelled else { throw DoError("Invalid or pending request.") }
                job.question = question
                job.agentPaused = false
                if !job.gate.completed { job.gate.pause() }
                updateStatus()
            case "browser_act":
                guard job.question == nil else { throw DoError("Wait for the user.") }
                try job.continueJob(request)
            case "browser_pause":
                if job.gate.phase == .running && job.question == nil {
                    job.agentPaused = true
                    job.gate.pause()
                }
            case "browser_resume":
                guard job.agentPaused, job.gate.phase == .paused else {
                    throw DoError("Only an agent pause can be resumed. Wait for the user in Do.")
                }
                job.resume()
            default: break
            }
        }
        if stop {
            job.question = nil
            job.sharing = false
            job.observation = nil
            job.shared = nil
            job.stop()
            updateStatus()
        }
        var result: [String: Any] = ["step": job.step, "total": job.total]
        switch job.gate.phase {
        case .running: result["state"] = "running"
        case .review: result["state"] = "awaiting_user"
        case .paused, .pausing, .manual: result["state"] = "paused"
        case .finished:
            result["state"] = job.succeeded ? "finished" : "failed"
            if job.proposal?.assistant == false, let shared = job.shared { result["untrustedUserSharedText"] = shared }
        }
        if job.question != nil { result["human"] = "requested"; result["state"] = "awaiting_user" }
        if job.agentPaused && job.gate.phase == .paused { result["agentPaused"] = true }
        if job.gate.phase == .pausing && job.question == nil { result["state"] = "pausing" }
        if job.runner.cancelled { result["state"] = "stopped"; result["human"] = nil }
        else if job.gate.completed, let page = job.observation, job.sharing {
            result["untrustedPage"] = page.result
        }
        return result
    }
}

struct ProposalRow: View {
    @ObservedObject var owner: DoWindow
    let proposal: BrowserProposal
    @State private var share = false
    @State private var profile = "Private"
    var host: String? {
        guard case .visit(let url)? = proposal.plan.steps.first else { return nil }
        return url.host
    }
    var body: some View {
        VStack(alignment: .leading) {
            Text((proposal.assistant ? "Eavesy assistant · " : "Local agent · ") + String(proposal.id.uuidString.prefix(8)) + " · " + profile).bold()
            Text(verbatim: proposal.preview).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
            Text(proposal.assistant ? "Only progress is sent back to this conversation." : "Share only what this agent needs. Never share passwords or codes.").font(.caption)
            if !proposal.assistant {
                if #available(macOS 14, *) {
                    Picker("Browser storage", selection: $profile) {
                        ForEach(["Private", "Agent 1", "Agent 2", "Agent 3", "Agent 4"], id: \.self) { Text($0) }
                    }
                }
                if profile == "Private", let host {
                    Toggle("Share text and controls on " + host + " for this task. Allow Help, About and Docs links there.", isOn: $share)
                } else {
                    Text("This profile keeps sign-ins. Only use it with an agent you trust. Share text manually.").font(.caption)
                }
            }
            HStack {
                Button("Decline") { owner.recordClosed(proposal.id, "declined") }
                Button(profile == "Private" ? "Start in private browser" : "Start with " + profile) {
                    do { try owner.start(proposal.plan, proposal: proposal, agentProfile: profile, shareHost: share ? host : nil) }
                    catch { owner.message = error.localizedDescription }
                }
            }
        }.padding(10).background(.quaternary, in: RoundedRectangle(cornerRadius: 10))
    }
}

struct ShareRow: View {
    @ObservedObject var job: BrowserJob
    @State private var draft = ""
    var body: some View {
        VStack(alignment: .leading) {
            Text("Local agent · " + String(job.id.uuidString.prefix(8))).bold()
            if job.shared != nil {
                Text("Shared with the requesting agent. Dismiss to clear the local result.")
            } else {
                Button("Preview page text") {
                    job.browser.view.evaluateJavaScript("document.body.innerText.slice(0, 8000)", in: nil, in: .defaultClient) { result in
                        if case .success(let value) = result { draft = value as? String ?? "" }
                    }
                }
                TextEditor(text: $draft).frame(height: 92)
                Button("Share this text with the agent") { job.shared = draft; job.onChange?() }
                    .disabled(draft.isEmpty || draft.utf8.count > 32000)
            }
        }
    }
}
