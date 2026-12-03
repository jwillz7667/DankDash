import Foundation
import ImageIO
import UniformTypeIdentifiers

/// Turns a file the system picker handed back into a ``PickedDocument``
/// the upload path accepts (H-21).
///
/// The server and ``DriverDocumentUploadClient`` accept only
/// `image/jpeg`, `image/png` and `application/pdf`. The Photos library
/// hands back HEIC/HEIF (and the Files picker can too), so any other
/// still image is re-encoded as JPEG here, before the reducer stores it.
/// Re-encoding copies only the pixel data and the orientation: GPS and
/// other capture metadata are dropped, which is what we want for an ID
/// photo. `sizeBytes` is always read from the final file on disk, so the
/// signed `Content-Length` matches the bytes the upload PUTs.
///
/// Pure Foundation + ImageIO, so it runs under `swift test` on macOS; the
/// UIKit presentation lives in the DankDasher app target.
public enum PickedDocumentNormalizer {
  /// Normalizes `fileURL` in place: a JPEG, PNG or PDF is returned as is,
  /// any other image is replaced by a JPEG next to it (the original is
  /// deleted), and anything else throws `.unsupportedType`.
  public static func normalize(
    fileURL: URL,
    capturedAt: Date,
    fileManager: FileManager = .default
  ) throws -> PickedDocument {
    let type = UTType(filenameExtension: fileURL.pathExtension.lowercased())
    let finalURL: URL
    let mimeType: String
    if let type, type.conforms(to: .pdf) {
      finalURL = fileURL
      mimeType = "application/pdf"
    } else if let type, type.conforms(to: .jpeg) {
      finalURL = fileURL
      mimeType = "image/jpeg"
    } else if let type, type.conforms(to: .png) {
      finalURL = fileURL
      mimeType = "image/png"
    } else if let type, type.conforms(to: .image) {
      finalURL = try reencodeAsJPEG(fileURL, fileManager: fileManager)
      mimeType = "image/jpeg"
    } else {
      throw DocumentPickerClientError.unsupportedType(type?.identifier ?? fileURL.pathExtension)
    }
    return PickedDocument(
      url: finalURL,
      mimeType: mimeType,
      sizeBytes: try fileSize(finalURL, fileManager: fileManager),
      capturedAt: capturedAt
    )
  }

  /// JPEG quality for re-encoded photos. Keeps a phone photo of a card
  /// legible while staying well under the 10 MiB upload ceiling.
  static let jpegQuality = 0.85

  static func reencodeAsJPEG(_ sourceURL: URL, fileManager: FileManager) throws -> URL {
    guard
      let source = CGImageSourceCreateWithURL(sourceURL as CFURL, nil),
      let image = CGImageSourceCreateImageAtIndex(source, 0, nil)
    else {
      throw DocumentPickerClientError.underlying("could not decode the picked image")
    }
    let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any]
    var options: [CFString: Any] = [kCGImageDestinationLossyCompressionQuality: jpegQuality]
    if let orientation = properties?[kCGImagePropertyOrientation] {
      options[kCGImagePropertyOrientation] = orientation
    }

    let destinationURL = sourceURL.deletingPathExtension().appendingPathExtension("jpg")
    guard
      let destination = CGImageDestinationCreateWithURL(
        destinationURL as CFURL,
        UTType.jpeg.identifier as CFString,
        1,
        nil
      )
    else {
      throw DocumentPickerClientError.underlying("could not create the JPEG file")
    }
    CGImageDestinationAddImage(destination, image, options as CFDictionary)
    guard CGImageDestinationFinalize(destination) else {
      throw DocumentPickerClientError.underlying("could not write the JPEG file")
    }
    try fileManager.removeItem(at: sourceURL)
    return destinationURL
  }

  static func fileSize(_ url: URL, fileManager: FileManager) throws -> Int {
    let attributes = try fileManager.attributesOfItem(atPath: url.path)
    guard let size = (attributes[.size] as? NSNumber)?.intValue, size > 0 else {
      throw DocumentPickerClientError.underlying("the picked file is empty")
    }
    return size
  }
}
