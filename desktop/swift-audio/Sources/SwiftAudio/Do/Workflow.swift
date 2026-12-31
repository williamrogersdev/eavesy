import Foundation
#if canImport(FoundationModels)
import FoundationModels
#endif

enum DoStep {
    case native(Plan)
    case launch(String)
    case note(String)
    case pageNote
    case search(String, String)
    case visit(URL)
    case fill(String, String)
    case click(String)

    var cost: Int {
        if case .native(let plan) = self { return plan.goal == nil ? plan.clicks.count : 6 }
        return 1
    }
}

struct DoWorkflow {
    let steps: [DoStep]

    static let searchApps = ["calendar", "notes", "finder", "mail"]

    static func website(_ text: String) throws -> URL {
        let address = text.contains("://") ? text : "https://" + text
        guard !address.contains(where: { $0.isWhitespace || $0 == "\\" }),
              let url = URL(string: address), url.scheme == "https", url.user == nil,
              url.password == nil, url.port == nil, let host = url.host,
              host.contains("."), host.last?.isLetter == true, !host.hasSuffix(".local") else {
            throw DoError("Use a public HTTPS website without a username, password or port.")
        }
        return url
    }

    static func parse(_ raw: String, checkInstalledApps: Bool = true) throws -> DoWorkflow {
        // A proposed guest app may be absent on the host. Resolve it inside
        // the guest before Run, without looking up the host's applications.
        func available(_ name: String) -> Bool {
            !name.isEmpty && (!checkInstalledApps || appURL(name) != nil)
        }
        guard raw.count <= 3000 else { throw DoError("Shorten the request to 3,000 characters.") }
        let parts = try split(raw)
        guard (1...12).contains(parts.count) else { throw DoError("Use 1–12 steps.") }
        var steps: [DoStep] = []
        var app: String?
        var onWeb = false
        for part in parts {
            let lower = part.lowercased()
            func after(_ n: Int) -> String {
                String(part.dropFirst(n)).trimmingCharacters(in: .whitespaces)
            }
            if let match = part.wholeMatch(of: #/(?i)search (Calendar|Notes|Finder|Mail) for (.+)/#) {
                app = String(match.1)
                onWeb = false
                steps.append(.search(String(match.1), String(match.2)))
            } else if lower.hasPrefix("search the web for ") || lower.hasPrefix("search wikipedia for ") {
                let wiki = lower.hasPrefix("search wikipedia for ")
                let query = unquote(after(wiki ? 21 : 19))
                guard !query.isEmpty else { throw DoError("Include search terms.") }
                var url = URLComponents(string: wiki ? "https://en.wikipedia.org/wiki/Special:Search" : "https://www.google.com/search")!
                url.queryItems = [URLQueryItem(name: wiki ? "search" : "q", value: query)]
                guard let address = url.url else { throw DoError("Invalid search.") }
                steps.append(.visit(address))
                app = nil
                onWeb = true
            } else if lower.hasPrefix("visit ") || (lower.hasPrefix("open ") && after(5).contains(".") && !after(5).contains(" ")) {
                steps.append(.visit(try website(after(lower.hasPrefix("visit ") ? 6 : 5))))
                app = nil
                onWeb = true
            } else if let match = part.wholeMatch(of: #/(?i)(?:type|write|put) (.+) (?:in|into|to) (.+)/#) {
                let value = unquote(String(match.1))
                let name = unquote(String(match.2))
                guard !value.isEmpty, !name.isEmpty, name.count <= 100 else { throw DoError("Provide text and a field name.") }
                if ["textedit", "text edit", "a new textedit document"].contains(name.lowercased()) {
                    if ["the page title and link", "the title and link"].contains(value.lowercased()), match.1.first != "\"" {
                        guard onWeb else { throw DoError("Visit a website before saving its title and link.") }
                        steps.append(.pageNote)
                    } else {
                        steps.append(.note(String(match.1)))
                    }
                    app = nil
                    onWeb = false
                } else {
                    if !onWeb, let app, Self.searchApps.contains(app.lowercased()), name.lowercased() == "search" {
                        steps.append(.search(app, String(match.1)))
                        continue
                    }
                    guard onWeb else { throw DoError("Visit a website first, or write into TextEdit.") }
                    steps.append(.fill(name, String(match.1)))
                }
            } else if lower.hasPrefix("click ") || lower.hasPrefix("press ") {
                let name = unquote(after(6))
                guard !name.isEmpty, name.count <= 100 else { throw DoError("Name one control.") }
                if onWeb { steps.append(.click(name)) }
                else if let app {
                    if case .native(var plan) = steps.last, plan.goal == nil, plan.expected == nil {
                        plan.clicks.append(name)
                        steps[steps.count - 1] = .native(plan)
                    } else { steps.append(.native(Plan(app: app, clicks: [name]))) }
                } else { throw DoError("Name the application or website first.") }
            } else if onWeb, !available(after(5)), let match = part.wholeMatch(of: #/(?i)open (?:the )?(.{1,100}?) (?:article|page|link|result|section)/#) {
                // On a site already, so it's something on the page and not an app.
                steps.append(.click(unquote(String(match.1))))
            } else if let plan = try Plan.parse(part) {
                guard !onWeb || available(plan.app) else {
                    throw DoError("No app is called \(plan.app). To follow a link on the page, say: click \(plan.app).")
                }
                app = plan.app
                onWeb = false
                steps.append(.native(plan))
            } else if lower.hasPrefix("open "), available(after(5)) {
                app = after(5)
                onWeb = false
                guard after(5).lowercased() != "eavesy" else { throw DoError("Choose another app.") }
                steps.append(.launch(after(5)))
            } else {
                throw DoError("Try Plan for a natural-language request, or use one of the examples.")
            }
        }
        var hasResult = false
        for step in steps {
            switch step {
            case .native(let plan):
                guard available(plan.app), plan.app.lowercased() != "eavesy" else { throw DoError("Unknown or unsupported app: " + plan.app) }
                if plan.expected != nil { hasResult = true }
            case .note(let value), .fill(_, let value), .search(_, let value):
                if !hasResult && ["the result", "the answer"].contains(value.lowercased()) {
                    throw DoError("Calculate a result first.")
                }
            default: break
            }
        }
        guard steps.reduce(0, { $0 + $1.cost }) <= 36 else { throw DoError("Use at most 36 actions.") }
        return DoWorkflow(steps: steps)
    }

    static func unquote(_ text: String) -> String {
        guard text.count >= 2, text.first == "\"", text.last == "\"" else { return text }
        return String(text.dropFirst().dropLast())
    }

    // Never split literal dictation at a word like “then” inside quotes.
    static func split(_ input: String) throws -> [String] {
        let text = input.replacingOccurrences(of: "“", with: "\"").replacingOccurrences(of: "”", with: "\"")
        let pieces = text.components(separatedBy: "\"")
        guard pieces.count % 2 == 1 else { throw DoError("Close the quotation marks around the text.") }
        guard !pieces.enumerated().contains(where: { $0.offset % 2 == 1 && $0.element.contains(where: \.isNewline) }) else {
            throw DoError("Use single-line quoted text.")
        }
        let mapped = pieces.enumerated().map { i, part in
            i % 2 == 1 ? part : part.replacingOccurrences(
                of: #"(?i)[,.;]?\s+(?:and\s+)?then\s+|\s*;\s*|\n+"#, with: "\n", options: .regularExpression)
        }.joined(separator: "\"")
        return mapped.split(separator: "\n").map {
            String($0).trimmingCharacters(in: .whitespaces).replacingOccurrences(of: #"[.]$"#, with: "", options: .regularExpression)
        }.filter { !$0.isEmpty }
    }
}

func mentionsHost(_ host: String, in prompt: String) -> Bool {
    let name = host.lowercased()
    let bare = name.hasPrefix("www.") ? String(name.dropFirst(4)) : name
    return prompt.lowercased().split { !$0.isLetter && !$0.isNumber && !".-_".contains($0) }
        .contains { token in
            let word = token.last == "." ? token.dropLast() : token
            return word == bare || word == "www." + bare
        }
}

#if canImport(FoundationModels)
@available(macOS 26, *)
func planRequest(_ prompt: String) async throws -> String {
    if let parsed = try? DoWorkflow.parse(prompt), parsed.steps.count > 1 { return prompt }
    let model = LanguageModelSession(instructions: """
    Translate the request into a short sequence of English instructions. Output only instructions, one per line.
    Available: Calculate 24 times 7 | In Calendar, click next month | In Finder, click Back |
    Write "text" into TextEdit | Write the result into TextEdit | Write the page title and link into TextEdit | Visit example.com |
    Search Wikipedia for whales | Search the web for whales | Search Calendar for calls | Type "words" into Search | Click More information.
    Example request: Multiply 8 by 9 and put the answer in TextEdit
    Output:
    Calculate 8 * 9
    Write the result into TextEdit
    Use only apps, websites and literal text from the request. Never invent a destination or action.
    Use "the result" for the last calculation. Use double quotes around literal input.
    For actions not in this list return UNSUPPORTED. No numbering or markdown.
    """)
    let candidate = try await model.respond(to: prompt, options: .init(sampling: .greedy)).content.trimmingCharacters(in: .whitespacesAndNewlines)
    let workflow = try DoWorkflow.parse(candidate)
    for step in workflow.steps {
        if case .visit(let url) = step, let host = url.host,
           !["www.google.com", "en.wikipedia.org"].contains(host),
           !mentionsHost(host, in: prompt) {
            throw DoError("Include the exact website address in your request.")
        }
    }
    return candidate
}
#endif
