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
        var reply: [String: Any] = ["request": request.request.uuidString]
        do { reply["result"] = try handle(request) }
        catch { reply["error"] = error.localizedDescription }
        if let data = try? JSONSerialization.data(withJSONObject: reply) {
            FileHandle.standardOutput.write(data + Data([10]))
        }
    }

    func handle(_ request: BridgeRequest) throws -> [String: Any] {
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
        guard ["browser_status", "browser_stop"].contains(request.operation), let id = request.job else {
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
        if stop && !job.gate.completed { job.stop() }
        var result: [String: Any] = ["step": job.step, "total": job.total]
        switch job.gate.phase {
        case .running: result["state"] = "running"
        case .review: result["state"] = "awaiting_user"
        case .paused, .pausing, .manual: result["state"] = "paused"
        case .finished:
            result["state"] = job.succeeded ? "finished" : "failed"
            if job.proposal?.assistant == false, let shared = job.shared { result["untrustedUserSharedText"] = shared }
        }
        if job.runner.cancelled { result["state"] = "stopped" }
        return result
    }
}

struct ProposalRow: View {
    @ObservedObject var owner: DoWindow
    let proposal: BrowserProposal
    var body: some View {
        VStack(alignment: .leading) {
            Text((proposal.assistant ? "Eavesy assistant · " : "Local agent · ") + String(proposal.id.uuidString.prefix(8)) + " · Private browser").bold()
            Text(verbatim: proposal.preview).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
            Text(proposal.assistant ? "Only progress is sent back to this conversation." : "No page contents are returned unless you share them.").font(.caption)
            HStack {
                Button("Decline") { owner.recordClosed(proposal.id, "declined") }
                Button("Start in private browser") {
                    do { try owner.start(proposal.plan, proposal: proposal) }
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
                Button("Share this text with the agent") { job.shared = draft }
                    .disabled(draft.isEmpty || draft.utf8.count > 32000)
            }
        }
    }
}
