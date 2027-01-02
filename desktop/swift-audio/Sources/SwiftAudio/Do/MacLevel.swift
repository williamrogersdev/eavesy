import Foundation

/// How much you let an agent do without asking, as agent_level.rs spells it.
enum MacLevel: String {
    /// Asks for each app, and for each step that changes something.
    case ask
    /// Asks only before sending, deleting or paying, and for an app that holds secrets,
    /// runs commands or changes the Mac.
    case bigSteps = "big_steps"
    /// Never asks, whatever the app.
    case full
}

/// When full access ends by itself, as agent_level.rs spells it.
enum MacLasts: String {
    case always, eavesy, agent

    func offer(_ agent: String) -> String {
        switch self {
        case .always: return "Full access, and never ask again"
        case .eavesy: return "Full access until Eavesy quits"
        case .agent: return "Full access until \(agent) quits"
        }
    }
}

extension MacPolicy {
    static func step(_ control: MacControl, at level: MacLevel) -> MacStep {
        switch level {
        case .ask: return step(control)
        case .bigSteps: return isBig(control) ? .ask : .run
        case .full: return .run
        }
    }

    /// Whether this sends, deletes, hands out access or pays, as far as its name and
    /// address say.
    static func isBig(_ control: MacControl) -> Bool {
        if control.kind == .fill { return false }
        switch step(control) {
        case .never: return true
        // A link or tab called Orders only goes there, so it isn't one.
        case .ask where MacStanding.leadsToPaying(control.name): return true
        case .ask, .run: return acts(control.address) || MacStanding.asksEachTime(control.name) || sends(control.name)
        }
    }

    private static func sends(_ name: String) -> Bool {
        name.range(of: #"\b(send|submit|publish|post|senden|abschicken|veröffentlichen|envoyer|publier|enviar|publicar|invia|pubblica|verzenden)\b|送信|公開|发送|发布|보내기"#, options: [.regularExpression, .caseInsensitive]) != nil
    }

    /// Whether a name leaves open what the control does, such as OK, or can't be read here.
    static func isUnclear(_ name: String) -> Bool { MacStanding.isVague(name) || MacStanding.isUnread(name) }

    /// Eavesy's own windows are never an agent's to press, at any level: that would let it
    /// give itself more, and take Stop away from you.
    static func isEavesy(_ bundle: String?) -> Bool {
        bundle?.lowercased().hasPrefix("com.eavesy.") == true
    }

    /// What macOS itself asks you with, such as whether an app may use your files or open
    /// at all. A yes there lets other programs in, so no level reaches it.
    static func asksForMac(_ bundle: String?) -> Bool {
        ["com.apple.usernotificationcenter", "com.apple.coreservices.uiagent", "com.apple.securityagent", "com.apple.localauthentication.uiagent"].contains(bundle?.lowercased())
    }
}
