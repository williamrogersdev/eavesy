import EavesyKit
import UIKit
import UniformTypeIdentifiers

/// "Save to Eavesy" in the share sheet: the quick way to keep a screenshot
/// (share it from its preview) or any image, text or link. It writes each item
/// into the shared outbox, then hands the uploads to a background session, so
/// they finish without the app being opened. If the phone isn't signed in, or
/// the upload can't start, the app sends them the next time it runs.
///
/// An extension has little memory, so shared files are copied, or sized from
/// disk (`ImageEncoder`), and never read whole.
final class ShareViewController: UIViewController {
    private var started = false

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        // The sheet can appear more than once; the items are saved once.
        guard !started else { return }
        started = true
        Task {
            let saved = await saveAll()
            await show(saved > 0 ? "Saved to Eavesy" : "Couldn't save that")
            extensionContext?.completeRequest(returningItems: nil)
        }
    }

    private func saveAll() async -> Int {
        guard let root = AppGroup.outbox,
              let store = try? OutboxStore(root: root, loadNow: false, recovers: false) else { return 0 }
        var saved: [OutboxItem] = []
        let providers = (extensionContext?.inputItems as? [NSExtensionItem] ?? []).flatMap { $0.attachments ?? [] }
        for provider in providers {
            if provider.hasItemConformingToTypeIdentifier(UTType.image.identifier) {
                if let item = await image(provider, into: store) { saved.append(item) }
            } else if provider.hasItemConformingToTypeIdentifier(UTType.url.identifier) {
                guard let url = try? await provider.loadItem(forTypeIdentifier: UTType.url.identifier) as? URL,
                      let item = try? SharedCapture.keepText(url.absoluteString, in: store) else { continue }
                saved.append(item)
            } else if provider.hasItemConformingToTypeIdentifier(UTType.plainText.identifier) {
                guard let text = try? await provider.loadItem(forTypeIdentifier: UTType.plainText.identifier) as? String,
                      let item = try? SharedCapture.keepText(text, in: store) else { continue }
                saved.append(item)
            }
        }
        guard !saved.isEmpty else { return 0 }
        // The app, if it is running, reads them in at once.
        AppGroup.announceOutboxChange()
        await upload(saved, from: store)
        return saved.count
    }

    /// A shared image as a file where the app offers one (copied, or sized
    /// from disk), else as bytes or a UIImage.
    private func image(_ provider: NSItemProvider, into store: OutboxStore) async -> OutboxItem? {
        let fromFile: OutboxItem? = await withCheckedContinuation { continuation in
            _ = provider.loadFileRepresentation(forTypeIdentifier: UTType.image.identifier) { file, _ in
                // The file is only there until this returns: keep it now.
                continuation.resume(returning: file.flatMap { try? SharedCapture.keepImage(file: $0, in: store) })
            }
        }
        if let fromFile { return fromFile }
        guard let item = try? await provider.loadItem(forTypeIdentifier: UTType.image.identifier) else { return nil }
        if let url = item as? URL { return try? SharedCapture.keepImage(file: url, in: store) }
        if let data = item as? Data { return try? SharedCapture.keepImage(data, in: store) }
        guard let png = (item as? UIImage)?.pngData() else { return nil }
        return try? SharedCapture.keepImage(png, in: store)
    }

    /// Starts each upload in a background session of its own (two processes
    /// can't share one). What finishes while this sheet is still up is written
    /// down here; what finishes later wakes the app, which writes it down.
    private func upload(_ items: [OutboxItem], from store: OutboxStore) async {
        guard let (base, token) = AppGroup.credentials().current() else { return }
        let transport = BackgroundTransport(identifier: AppGroup.extensionSessionPrefix + UUID().uuidString) { finished in
            SyncEngine.record(finished, in: store)
            AppGroup.announceOutboxChange()
        }
        let api = EavesyAPI(base: base, transport: transport) { token }
        for item in items {
            guard let file = store.fileURL(item), let contentType = item.contentType else { continue }
            let mode: String? = switch item.kind {
            case .photo: "photo"
            case .screenshot: "screenshot"
            default: nil
            }
            guard let request = try? api.captureUploadRequest(clientId: item.id, contentType: contentType, title: item.title, capturedAt: item.createdAt, mode: mode) else { continue }
            await transport.enqueue(request, file: file)
        }
    }

    private func show(_ message: String) async {
        let label = UILabel()
        label.text = message
        label.font = .systemFont(ofSize: 15, weight: .semibold)
        label.textColor = .white
        label.textAlignment = .center
        label.backgroundColor = UIColor(red: 0.17, green: 0.145, blue: 0.137, alpha: 0.96)
        label.layer.cornerRadius = 18
        label.layer.masksToBounds = true
        label.frame = CGRect(x: 0, y: 0, width: 200, height: 44)
        label.center = view.center
        view.addSubview(label)
        try? await Task.sleep(for: .milliseconds(700))
    }
}
