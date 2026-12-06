import Foundation

/// What a typed search says besides its words: a time and a kind.
///
/// "meetings last week" is last week's meetings, not items with the words
/// "meetings" and "week" in them. The server reads a search the same way
/// (`web/src/server/search/query.ts`); this is the part of it that makes sense
/// for a list filtered while typing, on the phone's own clock and calendar.
public struct SearchQuery: Equatable, Sendable {
    /// The words left to look for, as typed. Empty when the search only names a time or a kind.
    public var words: [String] = []
    /// The first and last moment of the time named, in epoch milliseconds.
    public var since: Double?
    public var until: Double?
    /// The kind named, when one was.
    public var filter: LibraryFilter?

    /// True when a time or a kind was read out of the search.
    public var understood: Bool { since != nil || until != nil || filter != nil }

    public init(_ text: String, now: Date = Date(), calendar: Calendar = .current) {
        var calendar = calendar
        // Weeks start on Monday, as on the server.
        calendar.firstWeekday = 2
        var rest = " " + text.lowercased().split(whereSeparator: { !$0.isLetter && !$0.isNumber }).joined(separator: " ") + " "

        if let range = Self.time(in: &rest, now: now, calendar: calendar) {
            since = range.lowerBound.timeIntervalSince1970 * 1_000
            until = range.upperBound.timeIntervalSince1970 * 1_000 - 1
        }
        for (phrases, kind) in Self.kinds {
            for phrase in phrases where rest.contains(" \(phrase) ") {
                rest = rest.replacingOccurrences(of: " \(phrase) ", with: " ")
                // "meetings and voice notes" names both: no kind is left out.
                filter = filter == nil || filter == kind ? kind : .all
            }
        }
        if filter == .all { filter = nil }

        let typed = rest.split(separator: " ").map(String.init)
        // Filler is dropped only once something was understood: "the who" stays a search for those words.
        words = understood ? typed.filter { !Self.filler.contains($0) } : typed
    }

    // MARK: Kinds

    /// Only words that can hardly be anything else: "call" and "note" stay words to look for.
    private static let kinds: [([String], LibraryFilter)] = [
        (["voice recordings", "voice notes", "voice memos", "dictations"], .voice),
        (["meetings", "calls"], .meetings),
        (["screenshots", "pictures", "photos", "images"], .pictures),
        (["notes"], .notes),
    ]

    private static let filler: Set<String> = [
        "a", "an", "the", "and", "of", "in", "on", "at", "to", "for", "from", "with", "about", "my", "i", "had", "have", "did",
        "what", "show", "me", "look", "find", "all", "any", "that", "were", "was", "is", "are",
    ]

    // MARK: Times

    private static let weekdays = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"]
    private static let months = [
        "january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december",
    ]
    private static let counts: [String: Int] = [
        "a": 1, "one": 1, "two": 2, "three": 3, "four": 4, "five": 5, "six": 6, "seven": 7, "couple": 2, "few": 3,
    ]

    /// The first time named in `rest`, taken out of it.
    private static func time(in rest: inout String, now: Date, calendar: Calendar) -> Range<Date>? {
        let today = calendar.startOfDay(for: now)
        func day(_ offset: Int) -> Date { calendar.date(byAdding: .day, value: offset, to: today) ?? today }
        func take(_ pattern: String) -> [String]? {
            guard let regex = try? NSRegularExpression(pattern: "(?<= )(?:\(pattern))(?= )"),
                  let match = regex.firstMatch(in: rest, range: NSRange(rest.startIndex..., in: rest)),
                  let whole = Range(match.range, in: rest) else { return nil }
            let groups = (0..<match.numberOfRanges).map { Range(match.range(at: $0), in: rest).map { String(rest[$0]) } ?? "" }
            rest.replaceSubrange(whole, with: "")
            return groups
        }
        func count(_ word: String) -> Int { Int(word) ?? counts[word] ?? 1 }
        func unit(_ word: String) -> Calendar.Component { word.hasPrefix("day") ? .day : word.hasPrefix("week") ? .weekOfYear : word.hasPrefix("month") ? .month : .year }
        func start(of component: Calendar.Component, offset: Int) -> Range<Date>? {
            guard let this = calendar.dateInterval(of: component, for: now),
                  let from = calendar.date(byAdding: component, value: offset, to: this.start),
                  let to = calendar.date(byAdding: component, value: 1, to: from) else { return nil }
            return from..<to
        }
        let number = "\\d{1,3}|a|one|two|three|four|five|six|seven|couple|few"
        let units = "days?|weeks?|months?|years?"

        // "last 3 days", "past two weeks": up to now.
        if let m = take("(?:in |over |during )?(?:the )?(?:last|past) (\(number)) (\(units))") {
            guard let from = calendar.date(byAdding: unit(m[2]), value: -count(m[1]), to: today) else { return nil }
            return from..<max(now.addingTimeInterval(1), from.addingTimeInterval(1))
        }
        // "3 days ago" is that day; "2 weeks ago" and "a month ago" are the days around it.
        if let m = take("(\(number)) (?:of )?(\(units)) ago") {
            let component = unit(m[2])
            guard let center = calendar.date(byAdding: component, value: -count(m[1]), to: today) else { return nil }
            let slack = component == .day ? 0 : component == .weekOfYear ? 3 : component == .month ? 10 : 45
            let from = calendar.date(byAdding: .day, value: -slack, to: center) ?? center
            let to = calendar.date(byAdding: .day, value: slack + 1, to: center) ?? center
            return from..<to
        }
        if take("day before yesterday") != nil { return day(-2)..<day(-1) }
        if take("today|tonight|this morning|this afternoon") != nil { return today..<day(1) }
        if take("yesterday|last night") != nil { return day(-1)..<today }
        if let m = take("(this|last|past) (week|month|year)") {
            return start(of: unit(m[2]), offset: m[1] == "this" ? 0 : -1)
        }
        // "on tuesday", "last tuesday": the most recent one, today included only for "this".
        if let m = take("(?:(on|last|this) )?(\(weekdays.joined(separator: "|")))"), let wanted = weekdays.firstIndex(of: m[2]) {
            let current = calendar.component(.weekday, from: today) - 1
            var back = (current - wanted + 7) % 7
            if back == 0, m[1] != "this" { back = 7 }
            return day(-back)..<day(-back + 1)
        }
        // "in november", "november 2025": the latest one that has begun. "may" and "march" are
        // also plain words, so they need "in" before them or a year after.
        let plain = months.filter { $0 != "may" && $0 != "march" }.joined(separator: "|")
        let named = take("(?:in |during )(\(months.joined(separator: "|")))(?: (\\d{4}))?")
            ?? take("(\(months.joined(separator: "|"))) (\\d{4})")
            ?? take("(\(plain))()")
        if let m = named, let month = months.firstIndex(of: m[1]) {
            var year = Int(m[2]) ?? calendar.component(.year, from: now)
            if m[2].isEmpty, month + 1 > calendar.component(.month, from: now) { year -= 1 }
            guard let from = calendar.date(from: DateComponents(year: year, month: month + 1, day: 1)),
                  let to = calendar.date(byAdding: .month, value: 1, to: from) else { return nil }
            return from..<to
        }
        return nil
    }
}
