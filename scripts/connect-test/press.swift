// Presses the first thing in an app with this label, as VoiceOver would, waiting for it to appear:
//   press <process id> <label> [seconds]
// Prints what the app shows if it never does. With --text for a label, prints the text areas instead:
// Terminal's is what its window says.
import ApplicationServices
import Foundation

let arguments = CommandLine.arguments
guard arguments.count >= 3, let pid = pid_t(arguments[1]) else { print("press <process id> <label> [seconds]"); exit(2) }
guard AXIsProcessTrusted() else { print("This computer does not let the test press buttons."); exit(3) }
let label = arguments[2]
let app = AXUIElementCreateApplication(pid)
let pressable: Set<String> = ["AXButton", "AXMenuItem", "AXLink", "AXRadioButton", "AXTab"]

func value(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var found: CFTypeRef?
    return AXUIElementCopyAttributeValue(element, name as CFString, &found) == .success ? found : nil
}
func text(_ element: AXUIElement, _ name: String) -> String { (value(element, name) as? String) ?? "" }

func readText(_ element: AXUIElement, _ depth: Int = 0) {
    if text(element, kAXRoleAttribute) == "AXTextArea" { print(text(element, kAXValueAttribute)) }
    guard depth < 60 else { return }
    for child in (value(element, kAXChildrenAttribute) as? [AXUIElement]) ?? [] { readText(child, depth + 1) }
}
if label == "--text" { readText(app); exit(0) }

var seen: [String] = []
func find(_ element: AXUIElement, _ depth: Int = 0) -> AXUIElement? {
    let role = text(element, kAXRoleAttribute)
    let labels = [kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute].map { text(element, $0) }
    if !role.hasPrefix("AXMenu"), labels.contains(where: { !$0.isEmpty }) { seen.append("\(role) \(labels.filter { !$0.isEmpty }.joined(separator: " | "))") }
    if pressable.contains(role), labels.contains(where: { $0 == label || $0.hasPrefix(label + ",") }) { return element }
    guard depth < 60 else { return nil }
    for child in (value(element, kAXChildrenAttribute) as? [AXUIElement]) ?? [] {
        if let found = find(child, depth + 1) { return found }
    }
    return nil
}

let end = Date().addingTimeInterval(Double(arguments.count > 3 ? arguments[3] : "30") ?? 30)
repeat {
    seen = []
    if let found = find(app), AXUIElementPerformAction(found, kAXPressAction as CFString) == .success { print("Pressed \(label)"); exit(0) }
    Thread.sleep(forTimeInterval: 1)
} while Date() < end
print("Not found: \(label). The app shows:\n\(seen.prefix(150).joined(separator: "\n"))")
exit(1)
