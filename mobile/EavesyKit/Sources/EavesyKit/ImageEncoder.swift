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
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              let type = CGImageSourceGetType(source).flatMap({ UTType($0 as String) }) else { return nil }
        if type.conforms(to: .png) || type.conforms(to: .gif) || type.conforms(to: .webP) { return data }
        if type.conforms(to: .jpeg), let longest = longestEdge(source), longest <= maxPixel {
            // Small enough already: the same pixels, without where it was taken.
            // If that copy can't be made, it is drawn again below, which drops it too.
            guard hasPlace(source) else { return data }
            if let copy = withoutPlace(source) { return copy }
        }
        return downsized(source, maxPixel: maxPixel).flatMap { jpeg($0, quality: quality) }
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
