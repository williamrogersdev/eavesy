import SwiftUI

// Distinct from the string payload used for the owner's own drafts. Older
// guests reject this envelope instead of treating agent input as local input.
struct GuestProposal: Codable, Identifiable {
    let id: UUID
    let steps: String
    let assistant: Bool?

    init(id: UUID, steps: String, inGuest: Bool = false, assistant: Bool? = nil) throws {
        guard !steps.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              steps.utf8.count <= 3000, !steps.unicodeScalars.contains(where: {
                  CharacterSet.controlCharacters.union(.newlines).contains($0) || $0.properties.isBidiControl
              }) else { throw DoError("Use a single line of plain steps.") }
        _ = try DoWorkflow.parse(steps, checkInstalledApps: inGuest)
        self.id = id
        self.assistant = assistant
        self.steps = steps
    }
}

enum GuestPhase: String {
    case starting, awaitingGuest = "awaiting_guest", running, stopping
    case stopped, finished, failed, disconnected
    var terminal: Bool {
        switch self {
        case .stopped, .finished, .failed, .disconnected: true
        default: false
        }
    }
}

// Never forward arbitrary guest output (including Activity events) to MCP.
struct GuestEvents {
    private var line = Data()
    mutating func consume(_ bytes: Data) -> [GuestPhase] {
        var events: [GuestPhase] = []
        for byte in bytes {
            if byte == 10 {
                switch String(decoding: line, as: UTF8.self) {
                case "draft.running": events.append(.running)
                case "draft.finished": events.append(.finished)
                case "draft.failed": events.append(.failed)
                case "draft.stopped": events.append(.stopped)
                default: break
                }
                line.removeAll(keepingCapacity: true)
            } else if line.count < 64 { line.append(byte) }
        }
        return events
    }
}

struct GuestInbox {
    private(set) var pending: [GuestProposal] = []
    private(set) var active: UUID?
    private(set) var phase: GuestPhase?
    private var history = ClosedJobs()

    mutating func queue(_ proposal: GuestProposal) throws {
        guard pending.count < 4 else { throw DoError("Review existing virtual Mac requests first.") }
        guard state(proposal.id) == nil else { throw DoError("Check virtual_mac_status for this request.") }
        pending.append(proposal)
    }

    func state(_ id: UUID) -> String? {
        if pending.contains(where: { $0.id == id }) { return "awaiting_user" }
        if active == id { return phase?.rawValue }
        return history[id]
    }

    mutating func remove(_ id: UUID, reason: String) {
        guard pending.contains(where: { $0.id == id }) else { return }
        pending.removeAll { $0.id == id }
        history.record(id, reason)
    }

    mutating func begin(_ id: UUID) -> GuestProposal? {
        guard active == nil, let index = pending.firstIndex(where: { $0.id == id }) else { return nil }
        active = id
        phase = .starting
        return pending.remove(at: index)
    }

    mutating func update(_ id: UUID, _ next: GuestPhase) {
        guard active == id, phase != .stopping || next.terminal else { return }
        if next.terminal {
            history.record(id, next.rawValue)
            active = nil
            phase = nil
        } else { phase = next }
    }
}

extension DoWindow {
    func handleGuest(_ request: BridgeRequest) throws -> [String: Any] {
        guard !isGuest else { throw DoError("Nested virtual Macs are unavailable.") }
        if request.operation == "virtual_mac_propose", let steps = request.steps {
            guard proposals.count + guests.pending.count < 4 else { throw DoError("Review existing requests in Do first.") }
            let draft = try GuestProposal(id: request.request, steps: steps, assistant: request.assistant)
            try guests.queue(draft)
            updateStatus()
            return ["job": draft.id.uuidString, "state": "awaiting_user", "next": "Review in Do, then press Run inside the virtual Mac."]
        }
        guard ["virtual_mac_status", "virtual_mac_stop"].contains(request.operation),
              let id = request.job, guests.state(id) != nil else { throw DoError("Unknown virtual Mac request.") }
        if request.operation == "virtual_mac_stop" {
            if guests.active == id {
                guests.update(id, .stopping)
                virtualMac.cancelDraft()
            } else { guests.remove(id, reason: "withdrawn") }
            updateStatus()
        }
        return ["state": guests.state(id) ?? "disconnected"]
    }

    func sendGuest(_ id: UUID) {
        guard !isGuest, !virtualMac.running, controller == nil, !planning, !listening,
              let draft = guests.begin(id) else { return }
        virtualMac.start(draft.steps, proposal: draft) { [weak self] phase in
            self?.guests.update(id, phase)
            self?.updateStatus()
        }
        updateStatus()
    }
}

struct GuestProposalRow: View {
    @ObservedObject var owner: DoWindow
    @ObservedObject var vm: VirtualMac
    let draft: GuestProposal
    var body: some View {
        VStack(alignment: .leading) {
            Text((draft.assistant == true ? "Eavesy assistant · " : "Local agent · ") + String(draft.id.uuidString.prefix(8)) + " · Virtual Mac").bold()
            Text(verbatim: draft.steps).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
            Text("Sends a draft to your dedicated guest. Review it there before Run. The agent can see status and request cancellation.").font(.caption)
            HStack {
                Button("Decline") { owner.guests.remove(draft.id, reason: "declined"); owner.updateStatus() }
                Button("Send to virtual Mac") { owner.sendGuest(draft.id) }
                    .disabled(vm.running || owner.listening || owner.planning)
            }
        }.padding(10).background(.quaternary, in: RoundedRectangle(cornerRadius: 10))
    }
}

struct GuestReview: View {
    @ObservedObject var owner: DoWindow
    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Label("Virtual Mac", systemImage: "desktopcomputer").foregroundStyle(.secondary)
            Text(owner.guestDone ? "Task ended" : "Review the agent’s request").font(.title.bold())
            Text("These steps run inside this virtual Mac. The agent receives status updates only.")
            ScrollView {
                Text(verbatim: owner.command)
                    .font(.system(size: 17)).lineSpacing(4).textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading).padding(16)
            }.background(.background, in: RoundedRectangle(cornerRadius: 12))
            if !owner.message.isEmpty {
                Text(verbatim: owner.message).lineLimit(4).textSelection(.enabled)
            }
            HStack {
                if !owner.guestDone { Text("Press Esc during a run to stop.").foregroundStyle(.secondary) }
                Spacer()
                Button("Close") { owner.panel.close() }
                if !owner.guestDone {
                    Button("Run in virtual Mac") { owner.perform() }
                        .buttonStyle(.borderedProminent)
                        .keyboardShortcut(.return, modifiers: .command)
                }
            }.controlSize(.large)
        }.padding(26).frame(width: 610, height: 610)
        .onExitCommand { owner.panel.close() }
    }
}
