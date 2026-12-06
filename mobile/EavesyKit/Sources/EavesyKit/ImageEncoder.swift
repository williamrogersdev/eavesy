import Foundation
import ImageIO
import UniformTypeIdentifiers

/// Sizes a picture for the account before it is written to the outbox. A
/// camera frame is 12 to 48 megapixels and several megabytes; nothing that
/// reads it later needs more than this, and the upload is a fraction of the size.
public enum ImageEncoder {
    /// The longest edge kept, in pixels.
    public static let photoMaxPixel = 3_072
    public static let photoQuality = 0.8

    /// Whether the bytes are a picture at all, whatever happens when it is sized.
    public static func isImage(_ data: Data) -> Bool {
        CGImageSourceCreateWithData(data as CFData, nil).flatMap(CGImageSourceGetType) != nil
    }

    /// Image bytes as picked or shared, made ready to keep as a picture.
    /// What every browser shows and the account takes keeps its pixels: a
    /// JPEG no longer than `maxPixel` on its long edge (copied without the
    /// place it was taken), a PNG (sharp text), a GIF (its frames) and a WebP.
    /// Everything else (a larger JPEG, HEIC, TIFF, a raw frame) comes back as
    /// a JPEG of at most that size, which carries no place either.
    /// Nil when the bytes aren't an image or it couldn't be made (`isImage`
    /// tells the two apart).
    public static func photo(from data: Data, maxPixel: Int = photoMaxPixel, quality: Double = photoQuality) -> Data? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
        switch photo(source, maxPixel: maxPixel, quality: quality) {
        case .original: return data
        case .made(let bytes, _): return bytes
        case nil: return nil
        }
    }

    /// What `photo(from:)` decides for a picture in a file.
    public enum Kept: Equatable, Sendable {
        /// The file can be kept as it is; its content type.
        case original(String)
        /// New bytes and their content type.
        case made(Data, String)
    }

    /// The same, read from a file: a picture kept as it is is never read
    /// whole, and one that is sized is decoded only at the smaller size. What
    /// the share extension uses, which has little memory to spare.
    public static func photo(fromFile file: URL, maxPixel: Int = photoMaxPixel, quality: Double = photoQuality) -> Kept? {
        guard let source = CGImageSourceCreateWithURL(file as CFURL, nil) else { return nil }
        return photo(source, maxPixel: maxPixel, quality: quality)
    }

    /// Whether a file is a picture at all.
    public static func isImage(file: URL) -> Bool {
        CGImageSourceCreateWithURL(file as CFURL, nil).flatMap(CGImageSourceGetType) != nil
    }

    private static func photo(_ source: CGImageSource, maxPixel: Int, quality: Double) -> Kept? {
        guard let type = CGImageSourceGetType(source).flatMap({ UTType($0 as String) }) else { return nil }
        if type.conforms(to: .png) || type.conforms(to: .gif) || type.conforms(to: .webP) { return .original(type.preferredMIMEType ?? "image/png") }
        if type.conforms(to: .jpeg), let longest = longestEdge(source), longest <= maxPixel {
            // Small enough already: the same pixels, without where it was taken.
            // If that copy can't be made, it is drawn again below, which drops it too.
            guard hasPlace(source) else { return .original("image/jpeg") }
            if let copy = withoutPlace(source) { return .made(copy, "image/jpeg") }
        }
        return downsized(source, maxPixel: maxPixel).flatMap { jpeg($0, quality: quality) }.map { .made($0, "image/jpeg") }
    }

    /// A frame straight from the camera. `orientation` is the EXIF value (1...8).
    public static func photo(from image: CGImage, orientation: UInt32 = 1, maxPixel: Int = photoMaxPixel, quality: Double = photoQuality) -> Data? {
        jpeg(image, orientation: orientation, maxPixel: maxPixel, quality: quality)
    }

    /// A small JPEG for a list row, from a file on this phone.
    public static func thumbnail(of file: URL, maxPixel: Int = 640, quality: Double = 0.7) -> Data? {
        guard let source = CGImageSourceCreateWithURL(file as CFURL, nil) else { return nil }
        return downsized(source, maxPixel: maxPixel).flatMap { jpeg($0, quality: quality) }
    }

    private static func hasPlace(_ source: CGImageSource) -> Bool {
        (CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any])?[kCGImagePropertyGPSDictionary] != nil
    }

    /// The same JPEG, its pixels untouched, with the GPS part of its metadata left out.
    private static func withoutPlace(_ source: CGImageSource) -> Data? {
        let out = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(out, UTType.jpeg.identifier as CFString, 1, nil) else { return nil }
        let options: [CFString: Any] = [kCGImageMetadataShouldExcludeGPS: true]
        return CGImageDestinationCopyImageSource(destination, source, options as CFDictionary, nil) ? out as Data : nil
    }

    /// Reads only as many pixels as the smaller picture needs, turned upright
    /// and never made larger. Drawn again, so none of the original's metadata comes with it.
    private static func downsized(_ source: CGImageSource, maxPixel: Int) -> CGImage? {
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: min(maxPixel, longestEdge(source) ?? maxPixel),
        ]
        return CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
    }

    private static func longestEdge(_ source: CGImageSource) -> Int? {
        guard let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let width = properties[kCGImagePropertyPixelWidth] as? Int,
              let height = properties[kCGImagePropertyPixelHeight] as? Int else { return nil }
        return max(width, height)
    }

    private static func jpeg(_ image: CGImage, orientation: UInt32 = 1, maxPixel: Int? = nil, quality: Double) -> Data? {
        let out = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(out, UTType.jpeg.identifier as CFString, 1, nil) else { return nil }
        var properties: [CFString: Any] = [
            kCGImageDestinationLossyCompressionQuality: quality,
            kCGImagePropertyOrientation: orientation,
        ]
        if let maxPixel, max(image.width, image.height) > maxPixel { properties[kCGImageDestinationImageMaxPixelSize] = maxPixel }
        CGImageDestinationAddImage(destination, image, properties as CFDictionary)
        return CGImageDestinationFinalize(destination) ? out as Data : nil
    }
}

public enum ImageBytes {
    /// The media type the server files these bytes under.
    public static func contentType(_ data: Data) -> String {
        let head = [UInt8](data.prefix(12))
        if head.starts(with: [0x89, 0x50, 0x4E, 0x47]) { return "image/png" }
        if head.starts(with: [0x47, 0x49, 0x46]) { return "image/gif" }
        if head.count == 12, head[4...7].elementsEqual([0x66, 0x74, 0x79, 0x70]) { return "image/heic" }
        if head.count == 12, head[8...11].elementsEqual([0x57, 0x45, 0x42, 0x50]) { return "image/webp" }
        return "image/jpeg"
    }
}
