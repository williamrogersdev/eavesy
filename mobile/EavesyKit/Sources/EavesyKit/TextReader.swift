import Foundation
import ImageIO
import Vision

/// Reads the words in a picture on this phone, so a screenshot or a photo of
/// a whiteboard can be searched and asked about. Nothing leaves the phone to do it.
public enum TextReader {
    /// What the account takes for one picture, in bytes of UTF-8.
    public static let maxBytes = 60_000
    /// Enough pixels to read small print; more only costs time.
    static let maxPixel = 2_560

    /// The words in the image at `file`, top to bottom, one line each.
    /// Nil when the file isn't a picture or can't be read; empty when it has no words.
    public static func read(_ file: URL) -> String? {
        guard let source = CGImageSourceCreateWithURL(file as CFURL, nil) else { return nil }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixel,
        ]
        guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
        return read(image)
    }

    public static func read(_ image: CGImage) -> String? {
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.usesLanguageCorrection = true
        request.automaticallyDetectsLanguage = true
        do {
            try VNImageRequestHandler(cgImage: image).perform([request])
        } catch {
            return nil
        }
        let lines = (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }
        return clipped(tidy(lines))
    }

    /// Lines as read, without the empty ones or the space around them.
    static func tidy(_ lines: [String]) -> String {
        lines.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }.joined(separator: "\n")
    }

    /// Cut at a whole line where there is one, so the account's limit is never passed.
    static func clipped(_ text: String, maxBytes: Int = maxBytes) -> String {
        guard text.utf8.count > maxBytes else { return text }
        var kept = Substring(text)
        while kept.utf8.count > maxBytes {
            if let cut = kept.lastIndex(of: "\n") {
                kept = kept[..<cut]
            } else {
                // One very long line: drop characters, never half of one.
                kept = kept.prefix(max(0, kept.count - max(1, (kept.utf8.count - maxBytes) / 4)))
            }
        }
        return String(kept)
    }
}
