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
    /// A field that holds exactly what this agent typed in it, so nothing of yours is there to lose.
    var ownText = false
    /// It's in the Mac's Calculator, where a button only works out a sum.
    var calculates = false
    /// It's in Reminders or Notes, where a name such as "Buy stamps" is something you wrote.
    var jotted = false
    /// The browser's own address bar, showing the address of the page. Nothing you wrote is there to lose.
    var showsAddress = false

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
        // In Reminders and Notes a row, or a key pressed in one, goes by what you wrote there.
        if namesPaying(control.label), !control.jotted || !["AXCell", "AXCheckBox", "key", "spot"].contains(control.role) { return .never }
        if control.kind == .fill {
            // Replacing what's there can lose it.
            return control.value.isEmpty || control.ownText || control.showsAddress || control.subrole == "AXSearchField" ? .run : .ask
        }
        if matches(control.label, committing) || matches(control.label, committingElsewhere) { return .ask }
        if control.calculates, control.role == "AXButton" { return .run }
        switch (control.role, control.subrole) {
        case ("AXLink", _) where acts(control.address): return .ask
        case ("AXLink", _): return hasPage(control.address) || navigating.contains(control.label.lowercased()) ? .run : .ask
        case ("AXDisclosureTriangle", _), ("AXPopUpButton", _), ("AXRadioButton", "AXTabButton"), ("AXTab", _): return .run
        default: return navigating.contains(control.label.lowercased()) || starting.contains(control.label.lowercased()) ? .run : .ask
        }
    }

    static let jotters: Set<String> = ["com.apple.reminders", "com.apple.notes"]

    static func namesPaying(_ label: String) -> Bool { matches(label, paying) || matches(label, payingElsewhere) }

    /// Whether this press changes how the selected text looks. Many apps show the button
    /// as pressed and leave the text alone unless they're in front.
    static func restyles(_ control: MacControl) -> Bool {
        control.kind == .press && ["bold", "italic", "underline"].contains(control.label.lowercased())
    }

    static func isAddressBar(identifier: String, label: String) -> Bool {
        identifier == "WEB_BROWSER_ADDRESS_AND_SEARCH_FIELD" || label.lowercased() == "address and search bar"
    }

    /// Whether this is the address of the page the window shows, whole or only its site, as
    /// browsers shorten it. Anything else in an address bar may be yours.
    static func isAddress(_ held: String, of page: URL?) -> Bool {
        guard let page, ["http", "https"].contains(page.scheme?.lowercased() ?? ""), let site = page.host else { return false }
        func bare(_ address: String) -> String {
            var text = Substring(address)
            for start in ["https://", "http://", "www."] where text.lowercased().hasPrefix(start) { text = text.dropFirst(start.count) }
            return String(text.hasSuffix("/") && !text.contains(where: { "?#".contains($0) }) ? text.dropLast() : text)
        }
        return !held.isEmpty && [page.absoluteString, page.port.map { "\(site):\($0)" } ?? site].contains { bare($0) == bare(held) }
    }

    static let calculator = "com.apple.calculator"

    /// Whether Return in this field only looks something up. What a field is called doesn't say so.
    static func searches(_ field: MacControl) -> Bool {
        field.kind == .fill && field.subrole == "AXSearchField"
    }

    /// Whether what's in a browser's address bar can be opened without asking: words to
    /// search for, or a page to look things up on. Any other address could carry
    /// something the agent read out to whoever is there, unless it's the front page of a site you named yourself.
    static func looksUp(address text: String, named: [String] = []) -> Bool {
        let text = text.trimmingCharacters(in: .whitespaces).lowercased()
        guard !text.isEmpty else { return false }
        if !text.contains(where: { "./:\\@".contains($0) }) { return text != "localhost" }
        guard !text.contains(where: \.isWhitespace), !text.contains("\\"),
              let url = URL(string: text.contains("://") ? text : "https://" + text), url.scheme == "https",
              url.user == nil, url.port == nil, let host = url.host, !acts(url) else { return false }
        if host == "wikipedia.org" || host.hasSuffix(".wikipedia.org") { return ["", "/"].contains(url.path) || url.path.hasPrefix("/wiki/") }
        let site = host.hasPrefix("www.") ? String(host.dropFirst(4)) : host
        if named.contains(where: { ($0.hasPrefix("www.") ? String($0.dropFirst(4)) : $0) == site }) { return ["", "/"].contains(url.path) && url.query == nil && url.fragment == nil }
        return ["google.com", "bing.com", "duckduckgo.com", "youtube.com"].contains(site) && ["", "/", "/search", "/results"].contains(url.path)
    }

    /// Fields and values an agent never sees.
    static func isSecret(_ text: String) -> Bool { matches(text, secret) }

    /// What stands in for a secret in anything an agent reads.
    static let hidden = "[hidden]"

    /// Keys and tokens in some text, told by their shape, whatever is written
    /// next to them. One shown cut short, like `sk-ant-…9f2c`, isn't one.
    static func keys(in text: String) -> [String] {
        guard let keyShape else { return [] }
        return keyShape.matches(in: text, range: NSRange(text.startIndex..., in: text)).compactMap { Range($0.range, in: text).map { String(text[$0]) } }
    }

    /// Enough of a key to recognize it by, and too little to use. Nil for
    /// anything shorter, such as a password, which would give too much away.
    static func fingerprint(_ secret: String) -> String? {
        guard secret.count >= 20, keys(in: secret) == [secret] else { return nil }
        return secret.prefix(4) + "…" + secret.suffix(4)
    }

    /// Text in pieces one key press can carry, never splitting a character.
    static func keystrokes(_ text: String) -> [[UniChar]] {
        var parts: [[UniChar]] = []
        for character in text {
            let units = Array(String(character).utf16)
            if let last = parts.last, last.count + units.count <= 16 { parts[parts.count - 1] += units } else { parts.append(units) }
        }
        return parts
    }

    private static let keyShape = try? NSRegularExpression(pattern: "(?:" + [
        // Ones that say what they are.
        #"(?<![A-Za-z0-9])(?:(?:sk|pk|rk)[-_][\w-]{16,}|gh[pousr]_\w{20,}|github_pat_\w{20,}|glpat-[\w-]{16,}|xox[abeprs]-[\w-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[\w-]{30,}|ph[xc]_\w{20,}|whsec_\w{16,}|cf[a-z]{2}_\w{20,}|eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,})"#,
        // Long runs with letters of both cases and digits all mixed up. Part of an address isn't one.
        #"(?<![\w/=.@%-])(?=[\w-]*[a-z][A-Z])(?=[\w-]*[A-Za-z][0-9])(?=[\w-]*[0-9][A-Za-z])[A-Za-z0-9_-]{32,}(?![/=@%])"#,
    ].joined(separator: "|") + #")(?![\w-]|…|\.\.|\*|•)"#
        + #"|-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]+?-----END [A-Z ]*PRIVATE KEY-----"#)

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

    /// Starts something empty, or changes how text looks. Nothing leaves the app and nothing is lost.
    private static let starting: Set<String> = [
        "new note", "new tab", "new window", "checklist", "bulleted list", "dashed list", "numbered list", "bold", "italic", "underline", "heading", "subheading",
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

enum MacField {
    /// Whether this text is what a field holds with more after it.
    static func adds(_ value: String, to held: String) -> Bool { addition(of: value, to: held) != nil }

    /// What this text adds to a field, and where, when all the field holds stays. Some apps
    /// end what they hold with line breaks of their own, as Notes does, and those can differ.
    static func addition(of value: String, to held: String) -> (place: Int, text: String)? {
        // Unit by unit: Swift calls some texts equal that a field doesn't.
        let value = Array(value.utf16), held = Array(held.utf16)
        let same = zip(value, held).prefix { $0 == $1 }.count
        guard same > 0, value.count > same, held[same...].allSatisfy(breaks.contains) else { return nil }
        return (same, String(decoding: value[same...], as: UTF16.self))
    }

    /// Whether a field holds this text, but for line breaks at the end.
    static func holds(_ value: String, _ held: String) -> Bool {
        func trimmed(_ text: String) -> [UInt16] { Array(text.utf16.reversed().drop(while: breaks.contains)) }
        return trimmed(value) == trimmed(held)
    }

    private static let breaks: Set<UInt16> = [0x0A, 0x0D]

    /// Where this text is in a field, as accessibility counts. Nil when it's not there, or
    /// more than once, since then it isn't clear which one was meant.
    static func range(of text: String, in held: String) -> NSRange? {
        let held = held as NSString
        let first = held.range(of: text, options: .literal)
        guard first.location != NSNotFound, held.range(of: text, options: [.literal, .backwards]) == first else { return nil }
        return first
    }
}

/// Something in a window an agent knows is there and never sees: a field for a
/// secret, or a key the window shows.
struct MacSecretSpot: Equatable {
    enum Kind: String { case field, value }
    let kind: Kind
    let label: String
    let filled: Bool
    /// The site it's on, or empty for the app itself.
    var place = ""
}

/// Tells when what a press or a scroll started is over, so nobody waits longer than it takes.
struct MacSettling {
    /// Some windows fill in piece by piece. Holding still for less than this may be the gap between two pieces.
    static let still = Duration.milliseconds(350)

    /// What the window showed before it. Without that, only the time tells.
    let before: MacWindow?
    let limit: Duration
    /// The newest reading, and when the window first showed that.
    private var last: (view: MacWindow, since: Duration)?

    init(before: MacWindow?, limit: Duration) {
        self.before = before
        self.limit = limit
    }

    /// Takes the newest reading, begun this long after the step.
    mutating func isOver(_ now: MacWindow, after elapsed: Duration) -> Bool {
        let since = last.flatMap { now.looksLike($0.view) ? $0.since : nil } ?? elapsed
        last = (now, since)
        if elapsed >= limit { return true }
        guard let before, !now.looksLike(before) else { return false }
        return elapsed - since >= Self.still
    }
}

/// What an agent was shown of a window. An action names the revision it was
/// chosen from, and each revision is good for one.
struct MacWindow {
    static let maxControls = 120
    static let maxSecrets = 20
    static let maxBytes = 40_000

    let revision = UUID()
    let title: String
    /// Which stretch of a long window this is, from 1.
    let part: Int
    private(set) var text: [String] = []
    private(set) var controls: [MacControl] = []
    private(set) var secrets: [MacSecretSpot] = []
    private(set) var cut = false
    private var bytes = 0

    /// Whether fields for secrets are in it, for an agent with full access.
    private let open: Bool

    init(title: String, part: Int = 1, open: Bool = false) {
        self.title = title
        self.part = part
        self.open = open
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
        guard open || control.kind != .fill || !(control.subrole == "AXSecureTextField" || MacPolicy.isSecret(control.label)) else { return false }
        guard controls.count < Self.maxControls else { cut = true; return false }
        guard fits(control.label.utf8.count + control.value.utf8.count + 120) else { return false }
        controls.append(control)
        return true
    }

    mutating func add(_ secret: MacSecretSpot) -> Bool {
        guard secrets.count < Self.maxSecrets, fits(secret.label.utf8.count + 80) else { return false }
        secrets.append(secret)
        return true
    }

    mutating func markCut() { cut = true }

    /// Whether they show the same things. Every reading has a revision of its own.
    func looksLike(_ other: MacWindow) -> Bool {
        title == other.title && part == other.part && cut == other.cut && text == other.text && controls == other.controls && secrets == other.secrets
    }

    func control(revision: UUID?, index: Int?, value: String?) throws -> MacControl {
        guard revision == self.revision, let index, controls.indices.contains(index) else {
            throw DoError("That view is out of date. Read mac_status again. Never repeat an uncertain action.")
        }
        let control = controls[index]
        switch (control.kind, value) {
        case (.press, .some): throw DoError("Only fill controls take a value.")
        case (.fill, .none): throw DoError("Supply the text to type.")
        case (.fill, .some(let value)):
            guard value.unicodeScalars.count <= 2000, !value.isEmpty, open || !MacPolicy.isSecret(control.label) else { throw DoError("Supply up to 2,000 characters of text without secrets.") }
            // What you approve on the card has to be what gets typed.
            guard !value.unicodeScalars.contains(where: { ($0 != "\n" && CharacterSet.controlCharacters.contains($0)) || $0.properties.isBidiControl }) else {
                throw DoError("Use plain text.")
            }
        case (.press, .none): break
        }
        return control
    }

    func result(_ access: MacAccess, allowed: Set<MacStanding> = [], at level: MacLevel = .ask) -> [String: Any] {
        var out: [String: Any] = ["revision": revision.uuidString, "title": title, "text": text.joined(separator: "\n"), "truncated": cut]
        if part > 1 { out["part"] = part }
        if !secrets.isEmpty {
            out["secrets"] = secrets.enumerated().map { index, secret -> [String: Any] in
                ["index": index, "kind": secret.kind.rawValue, "label": secret.label, "filled": secret.filled]
            }
        }
        guard access == .use else {
            // Things it can point at. What they hold is in the text.
            if !controls.isEmpty { out["targets"] = controls.enumerated().map { ["index": $0, "label": $1.name] as [String: Any] } }
            return out
        }
        out["controls"] = controls.enumerated().map { index, control -> [String: Any] in
            var row: [String: Any] = ["index": index, "kind": control.kind.rawValue, "role": control.role, "label": control.name]
            if !control.value.isEmpty { row["value"] = control.value }
            switch MacPolicy.step(control, at: level) {
            case .run: break
            case .ask: if !MacStanding.covers(control, in: allowed) { row["needsApproval"] = true }
            case .never: row["personOnly"] = true
            }
            return row
        }
        return out
    }
}
