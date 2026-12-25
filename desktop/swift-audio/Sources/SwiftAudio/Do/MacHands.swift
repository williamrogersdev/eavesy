import Foundation

/// What an agent wants to do at one spot in a picture.
enum MacGesture: Equatable {
    case click, double
    /// Opens the menu there, and chooses from it if the agent named an item.
    case right(String?)
    /// Clicks there, then types.
    case type(String)

    /// For the card: “Double-click” goes before the name of what's there.
    var verb: String {
        switch self {
        case .click, .type: return "Click"
        case .double: return "Double-click"
        case .right: return "Right-click"
        }
    }

    /// Tells a yes to one kind of click from a yes to another.
    var role: String {
        switch self {
        case .click, .type: return "spot"
        case .double: return "double-click"
        case .right: return "right-click"
        }
    }

    init(how: String?, item: String?) throws {
        switch (how, item) {
        case (nil, nil): self = .click
        case ("double", nil): self = .double
        case ("right", nil): self = .right(nil)
        case ("right", let item?):
            let shown = MacPolicy.plain(item, limit: 100)
            guard !shown.isEmpty, shown == item else { throw DoError("Give the item as the menu showed it.") }
            self = .right(shown)
        default: throw DoError("Click with how set to double or right, or leave it out. An item goes with right.")
        }
    }

    /// Text to type where no field says what it holds. Only what a person could type:
    /// anything else could be a key that does something.
    static func typing(_ text: String?) throws -> MacGesture {
        guard let text, !text.isEmpty, text.count <= 2000 else { throw DoError("Give the text, up to 2,000 characters.") }
        guard !text.unicodeScalars.contains(where: { $0 != "\n" && ($0.properties.generalCategory == .control || $0.properties.generalCategory == .privateUse || $0.properties.isBidiControl) }) else {
            throw DoError("Type plain text. Use line breaks, not tabs or control characters.")
        }
        return .type(text)
    }

    /// One event holds 20 UTF-16 units. A character stays whole unless it's longer than that.
    /// With `joined` false each gets its own, as some editors and games read single keys.
    static func chunks(_ line: some StringProtocol, joined: Bool = true) -> [String] {
        var parts: [String] = []
        for character in line {
            for piece in character.utf16.count <= 20 ? [String(character)] : character.unicodeScalars.map(String.init) {
                if joined, let last = parts.last, last.utf16.count + piece.utf16.count <= 20 {
                    parts[parts.count - 1] += piece
                } else {
                    parts.append(piece)
                }
            }
        }
        return parts
    }
}

/// A key pressed with others held down. Eavesy finds the command it stands for in the
/// app's own menus and presses that by name, so nothing reaches another app, macOS or a
/// shortcut of yours. Only the few in `pages` are ever pressed as keys.
struct MacShortcut: Equatable {
    static let modifiers = ["control", "option", "shift", "command"]
    /// What web pages and editors take that menus often don't list.
    private static let pages: Set<String> = ["b", "i", "u", "k", "return"]

    let key: String
    let held: Set<String>

    init(key: String?, with: [String], anywhere: Bool = false) throws {
        held = Set(with)
        guard let key, held.count == with.count, held.isSubset(of: Self.modifiers), held.contains("command") || held.contains("control") else {
            throw DoError("A shortcut holds command or control, and maybe shift or option.")
        }
        guard key == "return" || key == "delete" || (key.count == 1 && key.unicodeScalars.allSatisfy { $0.isASCII && $0.value > 32 && $0.value < 127 }) else {
            throw DoError("A shortcut's key is one letter, digit or sign, or return or delete.")
        }
        self.key = key.lowercased()
        // These hide the app or leave it, or can lose what isn't saved, whatever a menu calls them.
        guard anywhere || !["q", "w", "h", "m"].contains(self.key) else { throw DoError("No shortcut quits, closes, hides or minimizes. To close a tab or window, press its own button.") }
    }

    /// As Apple writes it, such as ⇧⌘K.
    var name: String {
        zip(Self.modifiers, ["⌃", "⌥", "⇧", "⌘"]).filter { held.contains($0.0) }.map(\.1).joined()
            + (["return": "↩", "delete": "⌫"][key] ?? key.uppercased())
    }

    /// Whether it may be pressed as a key when no menu has it.
    var worksInPages: Bool { held == ["command"] && Self.pages.contains(key) }

    /// Whether a menu item has this shortcut. Its modifiers count shift, option and
    /// control as 1, 2 and 4, and 8 says command isn't one of them.
    func matches(character: String, code: Int?, modifiers: Int) -> Bool {
        let wanted = (held.contains("shift") ? 1 : 0) + (held.contains("option") ? 2 : 0) + (held.contains("control") ? 4 : 0) + (held.contains("command") ? 0 : 8)
        guard modifiers == wanted else { return false }
        switch key {
        case "return": return character == "\r" || code == 36
        case "delete": return character == "\u{8}" || character == "\u{7F}" || code == 51
        default: return character.lowercased() == key
        }
    }
}
