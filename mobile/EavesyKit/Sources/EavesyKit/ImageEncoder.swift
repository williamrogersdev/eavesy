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

    /// Image bytes as picked or shared, made ready to keep as a picture.
    /// A camera format (JPEG or HEIC) comes back as a JPEG no longer than
    /// `maxPixel` on its long edge: JPEG because every browser can show it.
    /// A JPEG already that small, and any other format (a PNG's sharp text, a
    /// GIF's frames), comes back untouched. Nil when the bytes aren't an image.
    public static func photo(from data: Data, maxPixel: Int = photoMaxPixel, quality: Double = photoQuality) -> Data? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              let type = CGImageSourceGetType(source).flatMap({ UTType($0 as String) }) else { return nil }
        let isJPEG = type.conforms(to: .jpeg)
        guard isJPEG || type.conforms(to: .heic) || type.conforms(to: .heif) else { return data }
        if isJPEG, let longest = longestEdge(source), longest <= maxPixel { return data }
        // Reads only as many pixels as the smaller picture needs, turned upright.
        // The position the picture was taken at is not carried over.
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: min(maxPixel, longestEdge(source) ?? maxPixel),
        ]
        guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
        return jpeg(image, quality: quality)
    }

    /// A frame straight from the camera. `orientation` is the EXIF value (1...8).
    public static func photo(from image: CGImage, orientation: UInt32 = 1, maxPixel: Int = photoMaxPixel, quality: Double = photoQuality) -> Data? {
        jpeg(image, orientation: orientation, maxPixel: maxPixel, quality: quality)
    }

    /// A small JPEG for a list row, from a file on this phone.
    public static func thumbnail(of file: URL, maxPixel: Int = 640, quality: Double = 0.7) -> Data? {
        guard let source = CGImageSourceCreateWithURL(file as CFURL, nil) else { return nil }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: min(maxPixel, longestEdge(source) ?? maxPixel),
        ]
        guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
        return jpeg(image, quality: quality)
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
