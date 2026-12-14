import Foundation

struct Plan {
    let app: String
    let clicks: [String]
    var expected: Double?
    var goal: String?

    static func parse(_ raw: String) throws -> Plan? {
        let input = raw.trimmingCharacters(in: .whitespacesAndNewlines.union(.init(charactersIn: ".!?")))
        let lower = input.lowercased()
        for prefix in ["calculate ", "compute ", "open calculator and calculate ", "in calculator calculate ", "what is "] where lower.hasPrefix(prefix) {
            var formula = String(lower.dropFirst(prefix.count))
            if prefix == "what is " && formula.first?.isNumber != true { return nil }
            for (word, symbol) in [("multiplied by","*"),("times","*"),("plus","+"),("minus","-"),("divided by","/"),("×","*"),("÷","/"),("x","*"),("−","-")] {
                formula = formula.replacingOccurrences(of: word, with: symbol)
            }
            formula = formula.replacingOccurrences(of: " ", with: "")
            guard let match = formula.wholeMatch(of: #/([0-9]{1,7})([+*\/-])([0-9]{1,7})/#),
                  let a = Double(match.1), let b = Double(match.3) else {
                throw DoError("Try Calculate 24 times 7. Use two whole numbers up to seven digits each.")
            }
            let op: String
            let result: Double
            switch match.2 {
            case "+": op = "Add"; result = a + b
            case "-": op = "Subtract"; result = a - b
            case "*": op = "Multiply"; result = a * b
            default:
                guard b != 0 else { throw DoError("Cannot divide by zero.") }
                op = "Divide"; result = a / b
            }
            return Plan(app: "Calculator", clicks: ["All Clear"] + match.1.map(String.init) + [op] + match.3.map(String.init) + ["Equals"], expected: result)
        }
        guard lower.hasPrefix("in ") || lower.hasPrefix("open ") else { return nil }
        let text = String(input.dropFirst(lower.hasPrefix("in ") ? 3 : 5))
        guard let split = text.range(of: #"(?i)(?:,\s*| and | (?:click|press) )"#, options: .regularExpression) else { return nil }
        let app = String(text[..<split.lowerBound])
        var action = String(text[split.upperBound...])
        if text[split].lowercased().contains("click") || text[split].lowercased().contains("press") { action = "click " + action }
        guard !app.isEmpty, !action.isEmpty else { throw DoError("Try In Calculator, click 7 then click Add.") }
        if !action.lowercased().hasPrefix("click ") && !action.lowercased().hasPrefix("press ") {
            return Plan(app: app, clicks: [], goal: action)
        }
        let steps = action.replacingOccurrences(of: #"(?i),?\s+(?:and )?then\s+"#, with: "\n", options: .regularExpression)
            .components(separatedBy: "\n").map {
                $0.replacingOccurrences(of: #"(?i)^(click|press)\s+"#, with: "", options: .regularExpression)
                    .trimmingCharacters(in: .whitespaces)
            }
        guard steps.count <= 12, steps.allSatisfy({ !$0.isEmpty && $0.count <= 100 }) else { throw DoError("Use 1–12 named buttons.") }
        return Plan(app: app, clicks: steps)
    }
}

func appURL(_ name: String) -> URL? {
    let key = name.lowercased()
    let aliases = ["chrome":"Google Chrome", "settings":"System Settings", "calendar":"Calendar"]
    let target = aliases[key] ?? name
    for folder in ["/Applications", "/System/Applications", "/System/Applications/Utilities",
                   "/System/Library/CoreServices"] {
        let base = URL(fileURLWithPath: folder)
        if let entry = (try? FileManager.default.contentsOfDirectory(atPath: folder))?.first(where: {
            $0.caseInsensitiveCompare(target + ".app") == .orderedSame
        }) { return base.appendingPathComponent(entry) }
    }
    return nil
}


struct DoError: LocalizedError {
    let errorDescription: String?
    init(_ message: String) { errorDescription = message }
}
