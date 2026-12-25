import Foundation

/// A press you said yes to for the rest of one task: the same control, on the
/// same site or in the same app. It ends with the task.
struct MacStanding: Hashable {
    let role: String
    let name: String
    let place: String

    /// Stands for a control's place when Eavesy can't tell which site it's on.
    static let unknownPlace = "?"

    /// Nil where one yes can't speak for the next: typing over what a field
    /// holds, a step that can't be undone, hands out access or leads to paying,
    /// and a control whose name doesn't say what it does.
    init?(_ control: MacControl) {
        guard control.kind == .press, MacPolicy.step(control) == .ask, control.place != Self.unknownPlace,
              !MacPolicy.acts(control.address), !MacPolicy.namesPaying(control.name),
              !Self.asksEachTime(control.name),
              !Self.leadsToPaying(control.name), !Self.isUnread(control.name), !Self.isVague(control.label) else { return nil }
        role = control.role
        name = control.name
        place = control.place
    }

    /// For the card.
    var phrase: String {
        switch role {
        case "key": return name
        case "double-click": return "double-clicking “\(name)”"
        case "right-click": return "the right-click menu on “\(name)”"
        case "drag": return "dragging “\(name)”"
        default: return "“\(name)”"
        }
    }

    static func covers(_ control: MacControl, in allowed: Set<MacStanding>) -> Bool {
        MacStanding(control).map(allowed.contains) ?? false
    }

    /// Whether a name says it can't be undone or hands out access.
    static func asksEachTime(_ name: String) -> Bool { matches(name, eachTime) || matches(name, eachTimeElsewhere) }

    /// Whether a name is in a script none of the lists here have words in.
    static func isUnread(_ name: String) -> Bool { matches(name, unread) }

    /// Whether many different dialogs share this name.
    static func isVague(_ label: String) -> Bool { vague.contains(label.lowercased().trimmingCharacters(in: CharacterSet.alphanumerics.inverted)) }

    /// Whether a name is about a payment, bill or order, though it doesn't pay.
    static func leadsToPaying(_ name: String) -> Bool { matches(name, money) || matches(name, moneyElsewhere) }

    private static func matches(_ text: String, _ pattern: String) -> Bool {
        text.range(of: pattern, options: [.regularExpression, .caseInsensitive]) != nil
    }

    private static let eachTime = #"\b(delete|remove|erase|discard|trash|empty|clear|revoke|reset|restore|overwrite|quit|uninstall|install|allow|approve|authori[sz]e|grant|accept|agree|invite|share|transfer|merge|deploy|log ?out|sign ?out|unsubscribe)\b"#
    private static let money = #"\b(payments?|billing|bills?|invoices?|orders?|subscri(be|ptions?)|upgrade|refund|cancel plan)\b"#
    private static let moneyElsewhere = #"\b(zahlungen|zahlung|zahlungsart|rechnung|bestellung|bestellen|paiement|facturation|facture|commander|commande|pago|facturación|factura|pedido|pagamento|fatura|fattura|ordine|betaling|factuur|bestelling|płatność|faktura|zamówienie|platba|objednávka|ödeme|sipariş|betalning|beställning|bestilling|maksu|tilaus|fizetés|számla|rendelés|plată|comandă)\b|支払|請求|注文|支付|付款|账单|订单|결제|청구|주문"#
    private static let eachTimeElsewhere = #"\b(löschen|entfernen|erlauben|zulassen|supprimer|autoriser|eliminar|borrar|permitir|excluir|apagar|elimina|consenti|verwijderen|toestaan|teilen|einladen|zurücksetzen|abmelden|partager|inviter|réinitialiser|déconnexion|compartir|invitar|restablecer|compartilhar|convidar|condividi|invita|delen|uitnodigen|usuń|udostępnij|zezwól|wyloguj|smazat|odstranit|sdílet|povolit|sil|kaldır|paylaş|izin ver|radera|ta bort|dela|tillåt|slet|fjern|slett|tillad|tillat|poista|jaa|salli|törlés|megosztás|engedélyezés|șterge|partajează|permite)\b|削除|許可|共有|招待|リセット|ログアウト|删除|允许|分享|共享|邀请|重置|退出|삭제|허용|공유|초대|재설정|로그아웃"#
    /// A letter from a script none of these lists have words in.
    private static let unread = #"[^\p{Latin}\p{Han}\p{Hiragana}\p{Katakana}\p{Hangul}\p{Common}\p{Inherited}]"#
    /// Names many different dialogs share, and the one Eavesy gives a field
    /// that has none.
    private static let vague: Set<String> = [
        "", "ok", "okay", "yes", "no", "continue", "confirm", "proceed", "done", "apply", "next", "finish", "submit", "got it", "start", "go", "text field",
        "ja", "nein", "weiter", "fortfahren", "bestätigen", "fertig", "übernehmen", "anwenden", "absenden",
        "oui", "non", "continuer", "confirmer", "valider", "terminer", "terminé", "appliquer", "suivant",
        "sí", "si", "continuar", "confirmar", "aceptar", "listo", "hecho", "aplicar", "siguiente", "finalizar",
        "sim", "não", "concluir", "concluído", "avançar", "próximo", "seguinte", "aceitar",
        "sì", "continua", "conferma", "fine", "fatto", "applica", "avanti", "accetta",
        "nee", "doorgaan", "bevestigen", "gereed", "klaar", "toepassen", "volgende",
        "tak", "nie", "dalej", "kontynuuj", "potwierdź", "gotowe", "zastosuj", "ano", "ne", "pokračovat", "potvrdit", "hotovo", "použít", "další",
        "evet", "hayır", "devam", "devam et", "onayla", "tamam", "uygula", "ileri", "bitti",
        "nej", "fortsätt", "bekräfta", "klar", "klart", "använd", "nästa", "fortsæt", "bekræft", "færdig", "anvend", "næste", "nei", "fortsett", "bekreft", "ferdig", "bruk", "neste",
        "kyllä", "jatka", "vahvista", "valmis", "käytä", "seuraava", "igen", "nem", "folytatás", "megerősítés", "kész", "alkalmaz", "következő",
        "da", "nu", "continuă", "confirmă", "gata", "aplică", "următorul",
        "はい", "いいえ", "確定", "確認", "続行", "続ける", "完了", "適用", "次へ", "実行",
        "是", "否", "好", "确定", "确认", "继续", "完成", "应用", "下一步", "繼續", "套用", "提交",
        "예", "네", "아니요", "확인", "계속", "완료", "적용", "다음", "제출",
    ]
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

    /// What to show once a page without scroll areas has moved to the end of
    /// this part: the part that comes next, so the next scroll starts there.
    func scrolled(down: Bool, more: Bool) -> MacRange {
        guard !menus else { return .first }
        var next = self
        if down, more { next.part = min(part + 1, Self.maxPart) }
        if !down { next.part = max(part - 1, 1) }
        return next
    }

    /// Where a scroll bar goes, from 0 to 1, to move what it scrolls by most of
    /// a screen. Nil when everything already fits.
    static func scrollBar(from value: Double, down: Bool, visible: Double, content: Double) -> Double? {
        guard visible > 0, content > visible else { return nil }
        let page = visible * 0.9 / (content - visible)
        return min(max(value + (down ? page : -page), 0), 1)
    }

    func wants(_ text: String...) -> Bool {
        guard let find else { return true }
        return text.contains { $0.range(of: find, options: [.caseInsensitive, .diacriticInsensitive]) != nil }
    }
}
