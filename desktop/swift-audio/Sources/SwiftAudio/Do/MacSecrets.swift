import Foundation

/// Where a secret is about to go, as the agent was shown it.
enum MacSecretField {
    case plain(MacControl), secret(MacSecretSpot)

    var label: String {
        switch self {
        case .plain(let control): return control.label
        case .secret(let spot): return spot.label
        }
    }

    var filled: Bool {
        switch self {
        case .plain(let control): return !control.value.isEmpty
        case .secret(let spot): return spot.filled
        }
    }
}

/// Passwords and keys on their way from one field to another. They stay in this
/// process's memory: never on the clipboard, in a file, in a log, or in anything
/// an agent gets. All of them go once no agent has an app.
@MainActor final class MacSecrets {
    static let shared = MacSecrets()
    private static let limit = 8

    struct Held {
        let id = UUID()
        let value: String
        /// How you and the agent recognize it, without what it is.
        let name: String
        let from: String
        let job: UUID
        let agent: String
        let folder: String?
        /// The task it came from is over. It's only still here to be left out of views.
        var ended = false
    }

    private var held: [Held] = []

    func keep(_ value: String, called name: String, from place: String, job: UUID, agent: String, folder: String?) throws -> Held {
        guard !value.isEmpty else { throw DoError("There's nothing in that field.") }
        guard !["•", "…", "...", "***"].contains(where: { value.contains($0) }) else { throw DoError("It's only shown in part. Reveal it first, or use mac_point so the person can copy it.") }
        guard (4...8000).contains(value.count) else { throw DoError("That's too short or too long to be a password or key.") }
        // Copied twice in one task, it's the same one. Another agent's copy is its own.
        if let same = held.first(where: { !$0.ended && $0.job == job && $0.value == value && $0.name == name && $0.from == place }) { return same }
        guard held.filter({ !$0.ended }).count < Self.limit else { throw DoError("Eavesy is holding \(Self.limit) secrets already. Stop a task first.") }
        // This one keeps it out of views from here on.
        held.removeAll { $0.ended && $0.value == value }
        let new = Held(value: value, name: name, from: place, job: job, agent: agent, folder: folder)
        held.append(new)
        return new
    }

    /// Only for the agent that had it copied, while that task lasts.
    func find(_ id: UUID, agent: String, folder: String?) -> Held? {
        held.first { $0.id == id && !$0.ended && $0.agent == agent && $0.folder == folder }
    }

    /// Takes out everything it holds, and anything shaped like a key. A page can
    /// show a secret again after it's been put there.
    func hide(_ text: String) -> String {
        // The longest first, so a short one can't break up one it's part of.
        (held.map(\.value) + MacPolicy.keys(in: text)).sorted { $0.count > $1.count }.reduce(text) { text, value in
            guard value.count < 8 else { return text.replacingOccurrences(of: value, with: MacPolicy.hidden) }
            // A short one, such as a PIN, turns up inside other words and numbers.
            let alone = #"(?<![\p{L}\p{N}])"# + NSRegularExpression.escapedPattern(for: value) + #"(?![\p{L}\p{N}])"#
            return text.replacingOccurrences(of: alone, with: MacPolicy.hidden, options: .regularExpression)
        }
    }

    func end(_ job: UUID) {
        for index in held.indices where held[index].job == job { held[index].ended = true }
    }

    func clear() { held = [] }
}
