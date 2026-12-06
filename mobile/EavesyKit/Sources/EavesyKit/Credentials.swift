import Foundation
import Security

/// Where a secret is kept: one Keychain item, or something standing in for one in tests.
public protocol SecretSlot: Sendable {
    func read() -> String?
    /// Whether the slot took it. A failed write leaves what was there.
    func write(_ value: String) -> Bool
    func delete()
}

/// One generic-password item. `accessGroup` names a Keychain access group;
/// the App Group's identifier works as one, so the app and its share extension
/// read the same item without a team-prefixed group.
///
/// Without one, the slot is the process's own default group (its application
/// identifier), found at runtime. Never a query with no group: that matches
/// the item in every group the process can read, so deleting the app's old
/// copy would delete the shared one too.
public struct KeychainSlot: SecretSlot {
    public let service: String
    public let account: String
    public let accessGroup: String?

    public init(service: String, account: String, accessGroup: String? = nil) {
        self.service = service
        self.account = account
        self.accessGroup = accessGroup
    }

    public func read() -> String? {
        var query = self.query
        query[kSecReturnData as String] = true
        var out: AnyObject?
        guard SecItemCopyMatching(query as CFDictionary, &out) == errSecSuccess, let data = out as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }

    public func write(_ value: String) -> Bool {
        let data = Data(value.utf8)
        let updated = SecItemUpdate(query as CFDictionary, [kSecValueData as String: data] as CFDictionary)
        guard updated == errSecItemNotFound else { return updated == errSecSuccess }
        var item = query
        item[kSecValueData as String] = data
        // Readable with the screen locked, so a background upload can sign its request.
        item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlock
        return SecItemAdd(item as CFDictionary, nil) == errSecSuccess
    }

    public func delete() {
        SecItemDelete(query as CFDictionary)
    }

    private var query: [String: Any] {
        var query: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: account]
        if let group = accessGroup ?? Self.defaultGroup { query[kSecAttrAccessGroup as String] = group }
        return query
    }

    /// The group an item is added to when none is named: learnt once by adding
    /// a throwaway item and reading back where it went.
    static let defaultGroup: String? = {
        let probe: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "com.eavesy.mobile.group-probe",
            kSecAttrAccount as String: "probe",
        ]
        SecItemDelete(probe as CFDictionary)
        var add = probe
        add[kSecValueData as String] = Data()
        add[kSecReturnAttributes as String] = true
        var out: AnyObject?
        guard SecItemAdd(add as CFDictionary, &out) == errSecSuccess else { return nil }
        SecItemDelete(probe as CFDictionary)
        return (out as? [String: Any])?[kSecAttrAccessGroup as String] as? String
    }()
}

/// The device token, in the Keychain. Stored with the server it belongs to, so
/// a token is never sent to a different server than the one that issued it.
///
/// A slot can have more than one place: the shared one first, then where an
/// earlier build kept it. Reads take the first place that has something, so a
/// token whose move failed is still found; `migrate` moves it.
public struct Credentials: Sendable {
    public static let service = "com.eavesy.mobile.device-token"

    private let places: [SecretSlot]

    /// `account` names the slot: the token in use, or one waiting to be revoked.
    /// With `accessGroup`, the shared item comes first and the app's own item
    /// (where builds before the App Group kept it) is the fallback.
    public init(service: String = Credentials.service, account: String = "device-token", accessGroup: String? = nil) {
        guard let accessGroup else {
            places = [KeychainSlot(service: service, account: account)]
            return
        }
        var places: [SecretSlot] = [KeychainSlot(service: service, account: account, accessGroup: accessGroup)]
        if let own = Self.ownGroup(default: KeychainSlot.defaultGroup, shared: accessGroup) {
            places.append(KeychainSlot(service: service, account: account, accessGroup: own))
        }
        self.places = places
    }

    /// The group earlier builds wrote to, when it is a place of its own. On a
    /// phone it is the application identifier (`TEAMID.com.eavesy.mobile`).
    /// Where items with no group land in the shared group anyway (the
    /// simulator does this), or the group can't be learnt, there is one place:
    /// a second "old" place that is really the same item would be deleted as
    /// the old copy, taking the token with it.
    static func ownGroup(default found: String?, shared: String) -> String? {
        guard let found, found != shared else { return nil }
        return found
    }

    /// For tests: the places in the order they are read.
    public init(places: [SecretSlot]) {
        precondition(!places.isEmpty)
        self.places = places
    }

    public func token(for base: URL) -> String? {
        tokens(for: base).first
    }

    /// Every token in the slot: one for the token in use, any number waiting to be revoked.
    public func tokens(for base: URL) -> [String] {
        guard let stored = stored() else { return [] }
        return Self.decode(stored, for: base)
    }

    /// The server and token, whichever server it is: what the share extension
    /// uses, since it can't know which server a debug build was pointed at.
    public func current() -> (base: URL, token: String)? {
        guard let stored = stored() else { return nil }
        let lines = stored.split(separator: "\n").map(String.init)
        guard lines.count >= 2, let base = URL(string: lines[0]) else { return nil }
        return (base, lines[1])
    }

    @discardableResult
    public func save(token: String, for base: URL) -> Bool {
        save(tokens: [token], for: base)
    }

    /// Writes the first place that takes it, then empties the places after it
    /// so nothing older is read back. Returns whether any place took it. An
    /// empty list clears the slot.
    @discardableResult
    public func save(tokens: [String], for base: URL) -> Bool {
        guard !tokens.isEmpty else {
            clear()
            return true
        }
        let value = Self.encode(tokens, for: base)
        for (index, place) in places.enumerated() where place.write(value) {
            places.dropFirst(index + 1).forEach { $0.delete() }
            return true
        }
        return false
    }

    /// Moves what an earlier build kept in a later place into the first one.
    /// The old copy is deleted only once the new one is written, so a failed
    /// move leaves the token where it was and the next launch tries again.
    /// Returns whether the slot is now wholly in its first place.
    @discardableResult
    public func migrate() -> Bool {
        guard places.count > 1, let first = places.first else { return true }
        let later = places.dropFirst()
        if first.read() != nil {
            // Already moved (or saved there since): an older copy would only be read by mistake.
            later.forEach { $0.delete() }
            return true
        }
        guard let value = later.lazy.compactMap({ $0.read() }).first else { return true }
        guard first.write(value), first.read() == value else { return false }
        later.forEach { $0.delete() }
        return true
    }

    public func clear() {
        places.forEach { $0.delete() }
    }

    private func stored() -> String? {
        places.lazy.compactMap { $0.read() }.first
    }

    /// The stored form: the server's address, then one token per line.
    static func encode(_ tokens: [String], for base: URL) -> String {
        ([base.absoluteString] + tokens).joined(separator: "\n")
    }

    /// Tokens are only ever read back for the server they were stored with.
    static func decode(_ stored: String, for base: URL) -> [String] {
        let lines = stored.split(separator: "\n").map(String.init)
        guard lines.first == base.absoluteString else { return [] }
        return Array(lines.dropFirst())
    }
}
