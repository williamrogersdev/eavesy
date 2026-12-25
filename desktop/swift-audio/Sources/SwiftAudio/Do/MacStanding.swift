import Foundation

/// A step you said yes to for the rest of one task: the same control, on the
/// same site or in the same app. It ends with the task.
struct MacStanding: Hashable {
    let kind: MacControl.Kind
    let role: String
    let name: String
    let place: String

    /// Stands for a control's place when Eavesy can't tell which site it's on.
    static let unknownPlace = "?"

    /// Nil where one yes can't speak for the next: a step that can't be undone
    /// or hands out access, and a control whose name doesn't say what it does.
    init?(_ control: MacControl) {
        guard MacPolicy.step(control) == .ask, control.place != Self.unknownPlace,
              !MacPolicy.acts(control.address),
              control.name.range(of: Self.eachTime, options: [.regularExpression, .caseInsensitive]) == nil,
              control.name.range(of: Self.eachTimeElsewhere, options: [.regularExpression, .caseInsensitive]) == nil,
              !Self.vague.contains(control.label.lowercased().trimmingCharacters(in: CharacterSet.alphanumerics.inverted)) else { return nil }
        kind = control.kind
        role = control.role
        name = control.name
        place = control.place
    }

    static func covers(_ control: MacControl, in allowed: Set<MacStanding>) -> Bool {
        MacStanding(control).map(allowed.contains) ?? false
    }

    private static let eachTime = #"\b(delete|remove|erase|discard|trash|empty|clear|revoke|reset|restore|overwrite|quit|uninstall|install|allow|approve|authori[sz]e|grant|accept|agree|invite|share|transfer|merge|deploy|log ?out|sign ?out|unsubscribe|cancel (plan|subscription|order))\b"#
    private static let eachTimeElsewhere = #"\b(löschen|entfernen|erlauben|zulassen|supprimer|autoriser|eliminar|borrar|permitir|excluir|apagar|elimina|consenti|verwijderen|toestaan)\b|削除|許可|删除|允许|삭제|허용"#
    /// Names many different dialogs share, and the one Eavesy gives a field
    /// that has none.
    private static let vague: Set<String> = ["", "ok", "okay", "yes", "no", "continue", "confirm", "proceed", "done", "apply", "next", "finish", "text field", "submit"]
}

/// Which stretch of a window an agent wants to read.
struct MacRange: Equatable {
    static let maxPart = 5
    static let first = MacRange()

    var part = 1
    /// Only what contains this.
    var find: String?
    /// The app's menu bar instead of its window.
    var menus = false

    init() {}

    init(part: Int?, find: String?, menus: Bool?) throws {
        self.part = part ?? 1
        self.menus = menus ?? false
        self.find = find.map { MacPolicy.plain($0, limit: 100) }
        guard (1...Self.maxPart).contains(self.part) else { throw DoError("Part goes from 1 to \(Self.maxPart). Use find to get further.") }
        guard self.find != "" else { throw DoError("Say what to find.") }
    }

    func wants(_ text: String...) -> Bool {
        guard let find else { return true }
        return text.contains { $0.range(of: find, options: [.caseInsensitive, .diacriticInsensitive]) != nil }
    }
}
