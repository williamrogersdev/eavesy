import Foundation

/// What a local agent may do in one of your real apps. You choose this on the
/// card, for one task in one app. Nothing the agent sends can change it.
enum MacAccess: String {
    case look, use
}

/// One thing in a window an agent can act on.
struct MacControl: Equatable {
    enum Kind: String { case press, fill }
    let kind: Kind
    let role: String
    let subrole: String
    let label: String
    let value: String
    /// Where a link goes. The agent isn't told.
    var address: URL?
    /// The site it's on, or empty for the app itself.
    var place = ""
    /// The menu it's in, for one from the menu bar.
    var menu = ""

    var name: String { menu.isEmpty ? label : menu + " → " + label }
}

enum MacStep: Equatable {
    /// Moves around in the app, or types into an empty field.
    case run
    /// Could change, send or remove something. You click for each one.
    case ask
    /// Stays with you, whatever the agent says.
    case never
}

enum MacPolicy {
    /// Apps no agent gets, by bundle ID or its start. A shell would skip the
    /// agent's own command approvals, an agent's app would let it approve
    /// itself, and the rest hold your secrets or your Mac's security.
    private static let closed = [
        // Shells, and editors with one built in.
        "com.apple.Terminal", "com.googlecode.iterm2", "com.mitchellh.ghostty", "dev.warp.", "net.kovidgoyal.kitty",
        "org.alacritty", "io.alacritty", "com.github.wez.wezterm", "co.zeit.hyper", "org.tabby", "com.raphaelamorim.rio",
        "dev.commandline.waveterm", "com.cmuxterm.app", "com.conductor.app", "com.termius-dmg.mac",
        "com.microsoft.VSCode", "com.microsoft.VSCodeInsiders", "com.vscodium", "com.todesktop.", "com.exafunction.windsurf", "dev.zed.", "com.jetbrains.",
        "com.google.android.studio", "com.apple.dt.", "com.sublimetext.", "com.panic.Nova",
        "com.google.antigravity", "dev.kiro.", "com.trae.", "com.voideditor.", "com.rstudio.", "org.gnu.Emacs", "org.vim.", "com.qvacua.VimR", "com.neovide.",
        "com.barebones.bbedit", "com.macromates.TextMate",
        // Things that run or press other things.
        // Script Editor's ID really ends in 2.
        "com.apple.ScriptEditor", "com.apple.ScriptEditor2", "com.apple.Automator", "com.apple.shortcuts", "com.apple.ActivityMonitor", "com.apple.ScreenSharing",
        "com.raycast.", "com.runningwithcrayons.", "com.hegenberg.", "org.hammerspoon.", "com.stairways.keyboardmaestro",
        // Other computers, real and virtual, each with a shell of its own.
        "com.docker.", "com.electron.dockerdesktop", "dev.kdrag0n.MacVirt", "com.parallels.", "com.utmapp.UTM", "com.vmware.fusion",
        "com.lemonmojo.RoyalTSX", "com.philandro.anydesk", "com.teamviewer.", "com.carriez.rustdesk", "com.microsoft.rdc.",
        // Agents.
        "com.eavesy.", "com.anthropic.", "com.openai.",
        // Secrets and security.
        "com.apple.keychainaccess", "com.apple.Passwords", "com.1password.", "com.agilebits.", "com.bitwarden.", "com.lastpass.",
        "com.dashlane.", "com.nordsec.nordpass", "com.maxgoedjen.Secretive", "org.keepassxc.", "org.keepassx.", "in.sinew.", "me.proton.pass", "com.apple.systempreferences", "com.apple.SecurityAgent",
    ].map { $0.lowercased() }

    /// `roles` are the ones the app declares for the documents it opens. "Shell"
    /// is how a terminal says it runs them, so one not on the list is still caught.
    static func refusal(bundle: String?, roles: [String] = []) -> String? {
        guard let bundle = bundle?.lowercased(), !bundle.isEmpty else { return "Eavesy can't tell which app that is." }
        guard roles.contains("Shell") || closed.contains(where: { $0.hasSuffix(".") ? bundle.hasPrefix($0) : bundle == $0 || bundle.hasPrefix($0 + ".") || bundle.hasPrefix($0 + "-") }) else { return nil }
        return "Eavesy never lets an agent use that app. Shells, code editors, virtual machines, remote desktops, password managers, system settings and other agents stay with the person."
    }

    static func step(_ control: MacControl) -> MacStep {
        if matches(control.label, paying) || matches(control.label, payingElsewhere) { return .never }
        if control.kind == .fill {
            // Replacing what's there can lose it.
            return control.value.isEmpty || control.subrole == "AXSearchField" ? .run : .ask
        }
        if matches(control.label, committing) || matches(control.label, committingElsewhere) { return .ask }
        switch (control.role, control.subrole) {
        case ("AXLink", _) where acts(control.address): return .ask
        case ("AXLink", _): return hasPage(control.address) || navigating.contains(control.label.lowercased()) ? .run : .ask
        case ("AXDisclosureTriangle", _), ("AXPopUpButton", _), ("AXRadioButton", "AXTabButton"), ("AXTab", _): return .run
        default: return navigating.contains(control.label.lowercased()) ? .run : .ask
        }
    }

    /// Fields and values an agent never sees.
    static func isSecret(_ text: String) -> Bool { matches(text, secret) }

    private static let paying = #"\b(pay|pay now|buy|purchase|check ?out|place (your )?order|donate)\b"#
    private static let committing = #"\b(delete|remove|erase|discard|trash|archive|log ?out|sign ?out|send|submit|publish|post|share|invite|confirm|accept|agree|approve|allow|authori[sz]e|grant|enable|disable|install|uninstall|save|apply|merge|deploy|transfer|subscribe|unsubscribe|revoke|reset|restore|cancel (plan|subscription|order))\b"#
    // The same in other languages, for links. An unknown button asks in any of them.
    private static let payingElsewhere = #"\b(kaufen|bezahlen|zahlungspflichtig|zur kasse|acheter|passer (la )?commande|comprar|pagar|finalizar compra|acquista|paga ora|kopen|betalen|afrekenen)\b|購入|支払|注文を確定|购买|支付|付款|结账|구매|결제"#
    private static let committingElsewhere = #"\b(löschen|entfernen|senden|abschicken|abmelden|ausloggen|speichern|bestätigen|veröffentlichen|supprimer|envoyer|payer|publier|enregistrer|déconnecter|déconnexion|confirmer|eliminar|borrar|enviar|publicar|guardar|cerrar sesión|confirmar|excluir|apagar|salvar|sair|elimina|invia|pubblica|salva|esci|conferma|verwijderen|verzenden|opslaan|uitloggen|afmelden)\b|削除|送信|保存|公開|ログアウト|删除|发送|发布|退出|삭제|보내기|저장|로그아웃"#
    private static let acting = #"(?<![a-z])(pay|buy|purchase|check[-_]?out|donate|add|delete|remove|destroy|erase|discard|trash|archive|log[-_]?(out|off)|sign[-_]?(out|off)|send|submit|publish|share|invite|confirm|accept|agree|approve|allow|authori[sz]e|grant|enable|disable|activate|deactivate|install|uninstall|merge|deploy|transfer|subscribe|unsubscribe|revoke|reset|restore|cancel)(?![a-z])"#
    private static let secret = #"password|passcode|passphrase|\bpin\b|credit|card number|cvv|cvc|security code|verification code|one.time|\botp\b|2fa|secret|private key|api.?key|access.?token|recovery code"#
    private static let navigating: Set<String> = [
        "back", "forward", "go back", "go forward", "next", "previous", "home", "up", "reload", "refresh", "reload this page",
        "today", "next month", "previous month", "next week", "previous week", "next day", "previous day",
        "show sidebar", "hide sidebar", "toggle sidebar", "show more", "show less", "see more", "see all", "view all", "load more", "more",
        "expand", "collapse", "expand all", "collapse all", "search", "find", "filter", "sort", "zoom in", "zoom out", "details", "menu",
    ]

    /// Whether a link has a page to open. One that doesn't runs whatever the
    /// page wired to it, like a button.
    static func hasPage(_ url: URL?) -> Bool {
        guard let url, ["http", "https"].contains(url.scheme?.lowercased() ?? "") else { return false }
        return !url.absoluteString.hasSuffix("#")
    }

    /// Whether a link's address says it does something, like /logout or
    /// /cart/add, whatever its text says and in whatever language.
    static func acts(_ url: URL?) -> Bool {
        guard let url else { return false }
        let place = [url.path, url.query ?? "", url.fragment ?? ""].joined(separator: " ")
        return matches(place.removingPercentEncoding ?? place, acting)
    }

    private static func matches(_ text: String, _ pattern: String) -> Bool {
        text.range(of: pattern, options: [.regularExpression, .caseInsensitive]) != nil
    }

    /// Text from an app as one plain line: no control characters, and none that
    /// hide or reorder what you read on a card.
    static func plain(_ text: String, limit: Int) -> String {
        let kept = text.unicodeScalars.map { scalar -> Character in
            let hidden = scalar.properties.isBidiControl || scalar.properties.isDefaultIgnorableCodePoint
                || CharacterSet.controlCharacters.contains(scalar) || CharacterSet.newlines.contains(scalar)
            return hidden ? " " : Character(scalar)
        }
        return String(String(kept).split(separator: " ").joined(separator: " ").prefix(limit))
    }
}

/// What an agent was shown of a window. An action names the revision it was
/// chosen from, and each revision is good for one.
struct MacWindow {
    static let maxControls = 120
    static let maxBytes = 40_000

    let revision = UUID()
    let title: String
    /// Which stretch of a long window this is, from 1.
    let part: Int
    private(set) var text: [String] = []
    private(set) var controls: [MacControl] = []
    private(set) var cut = false
    private var bytes = 0

    init(title: String, part: Int = 1) {
        self.title = title
        self.part = part
    }

    /// False once there's no room, and says so to the agent.
    private mutating func fits(_ size: Int) -> Bool {
        guard bytes + size <= Self.maxBytes else { cut = true; return false }
        bytes += size
        return true
    }

    mutating func add(text line: String) {
        guard !line.isEmpty, text.last != line, fits(line.utf8.count) else { return }
        text.append(line)
    }

    /// Whether it was added, so the caller can keep its element at the same index.
    mutating func add(_ control: MacControl) -> Bool {
        // The scan skips these too. A secret field never gets a place in a view.
        guard control.kind != .fill || !(control.subrole == "AXSecureTextField" || MacPolicy.isSecret(control.label)) else { return false }
        guard controls.count < Self.maxControls else { cut = true; return false }
        guard fits(control.label.utf8.count + control.value.utf8.count + 120) else { return false }
        controls.append(control)
        return true
    }

    mutating func markCut() { cut = true }

    func control(revision: UUID?, index: Int?, value: String?) throws -> MacControl {
        guard revision == self.revision, let index, controls.indices.contains(index) else {
            throw DoError("That view is out of date. Read mac_status again. Never repeat an uncertain action.")
        }
        let control = controls[index]
        switch (control.kind, value) {
        case (.press, .some): throw DoError("Only fill controls take a value.")
        case (.fill, .none): throw DoError("Supply the text to type.")
        case (.fill, .some(let value)):
            guard value.unicodeScalars.count <= 2000, !value.isEmpty, !MacPolicy.isSecret(control.label) else { throw DoError("Supply up to 2,000 characters of text without secrets.") }
            // What you approve on the card has to be what gets typed.
            guard !value.unicodeScalars.contains(where: { ($0 != "\n" && CharacterSet.controlCharacters.contains($0)) || $0.properties.isBidiControl }) else {
                throw DoError("Use plain text.")
            }
        case (.press, .none): break
        }
        return control
    }

    func result(_ access: MacAccess, allowed: Set<MacStanding> = []) -> [String: Any] {
        var out: [String: Any] = ["revision": revision.uuidString, "title": title, "text": text.joined(separator: "\n"), "truncated": cut]
        if part > 1 { out["part"] = part }
        guard access == .use else { return out }
        out["controls"] = controls.enumerated().map { index, control -> [String: Any] in
            var row: [String: Any] = ["index": index, "kind": control.kind.rawValue, "role": control.role, "label": control.name]
            if !control.value.isEmpty { row["value"] = control.value }
            switch MacPolicy.step(control) {
            case .run: break
            case .ask: if !MacStanding.covers(control, in: allowed) { row["needsApproval"] = true }
            case .never: row["personOnly"] = true
            }
            return row
        }
        return out
    }
}
