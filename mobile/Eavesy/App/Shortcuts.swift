import AppIntents
import EavesyKit
import Foundation

// Each capture as an App Intent, so it can sit on the Action button, in
// Control Center, in Shortcuts and in Spotlight, and Siri can start it.

struct RecordIntent: AppIntent {
    static let title: LocalizedStringResource = "Record a voice note"
    static let description = IntentDescription("Opens Eavesy and starts recording.")
    static let openAppWhenRun = true

    @MainActor
    func perform() async throws -> some IntentResult {
        QuickActions.shared.run(.record)
        return .result()
    }
}

struct NoteIntent: AppIntent {
    static let title: LocalizedStringResource = "Jot a note"
    static let description = IntentDescription("Opens Eavesy on a new note.")
    static let openAppWhenRun = true

    @MainActor
    func perform() async throws -> some IntentResult {
        QuickActions.shared.run(.note)
        return .result()
    }
}

struct PhotoIntent: AppIntent {
    static let title: LocalizedStringResource = "Take a picture"
    static let description = IntentDescription("Opens Eavesy's camera.")
    static let openAppWhenRun = true

    @MainActor
    func perform() async throws -> some IntentResult {
        QuickActions.shared.run(.photo)
        return .result()
    }
}

struct ScreenshotIntent: AppIntent {
    static let title: LocalizedStringResource = "Save a screenshot"
    static let description = IntentDescription("Opens Eavesy on your recent screenshots.")
    static let openAppWhenRun = true

    @MainActor
    func perform() async throws -> some IntentResult {
        QuickActions.shared.run(.screenshot)
        return .result()
    }
}

/// Keeps a picture or some text without opening the app, and starts its
/// upload. "Take Screenshot" then "Save to Eavesy" is a one-press screenshot
/// on the Action button or the Back Tap.
struct SaveToEavesyIntent: AppIntent {
    static let title: LocalizedStringResource = "Save to Eavesy"
    static let description = IntentDescription("Keeps a picture or some text in Eavesy and sends it to your account, without opening the app.")
    static let openAppWhenRun = false

    @Parameter(title: "Image", supportedTypeIdentifiers: ["public.image"])
    var image: IntentFile?

    @Parameter(title: "Text")
    var text: String?

    static var parameterSummary: some ParameterSummary {
        Summary("Save \(\.$image) to Eavesy") { \.$text }
    }

    enum Failure: Error, CustomLocalizedStringResourceConvertible {
        case nothing, notAPicture
        var localizedStringResource: LocalizedStringResource {
            switch self {
            case .nothing: "There was nothing to save."
            case .notAPicture: "That isn't a picture Eavesy can keep."
            }
        }
    }

    @MainActor
    func perform() async throws -> some IntentResult & ProvidesDialog {
        let uploads = Uploads.shared
        await uploads.boot.value
        let store = uploads.store
        var saved = 0
        if let image {
            // Copied or sized from a file, as the share extension does, never decoded whole.
            let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
            defer { try? FileManager.default.removeItem(at: file) }
            try image.data.write(to: file, options: .atomic)
            do {
                try await Task.detached(priority: .userInitiated) { try SharedCapture.keepImage(file: file, in: store) }.value
            } catch SharedCapture.Failure.notAnImage {
                throw Failure.notAPicture
            }
            saved += 1
        }
        if let text, try await Task.detached(operation: { try SharedCapture.keepText(text, in: store) }).value != nil {
            saved += 1
        }
        guard saved > 0 else { throw Failure.nothing }
        uploads.sendSoon()
        return .result(dialog: "Saved to Eavesy")
    }
}

struct EavesyShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(intent: RecordIntent(), phrases: ["Record with \(.applicationName)", "Start a \(.applicationName) voice note"], shortTitle: "Record", systemImageName: "mic.fill")
        AppShortcut(intent: NoteIntent(), phrases: ["Jot a note in \(.applicationName)"], shortTitle: "Note", systemImageName: "square.and.pencil")
        AppShortcut(intent: PhotoIntent(), phrases: ["Take a picture with \(.applicationName)"], shortTitle: "Picture", systemImageName: "camera.fill")
        AppShortcut(intent: ScreenshotIntent(), phrases: ["Save a screenshot to \(.applicationName)"], shortTitle: "Screenshot", systemImageName: "rectangle.dashed.badge.record")
    }
}
