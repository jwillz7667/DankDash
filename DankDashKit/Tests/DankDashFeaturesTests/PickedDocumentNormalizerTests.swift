import XCTest
import Foundation
import ImageIO
import UniformTypeIdentifiers
import DankDashNetwork
@testable import DankDashFeatures

/// H-21: whatever the system picker returns must reach the uploader as a
/// type the server accepts (JPEG, PNG or PDF) with a size that matches the
/// bytes on disk, because that size is signed into the upload.
final class PickedDocumentNormalizerTests: XCTestCase {
  private var directory: URL!
  private let capturedAt = Date(timeIntervalSince1970: 1_780_000_000)

  override func setUpWithError() throws {
    try super.setUpWithError()
    directory = FileManager.default.temporaryDirectory
      .appendingPathComponent("normalizer-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
  }

  override func tearDownWithError() throws {
    if let directory, FileManager.default.fileExists(atPath: directory.path) {
      try FileManager.default.removeItem(at: directory)
    }
    try super.tearDownWithError()
  }

  func test_heic_isReencodedAsJPEG_withTheOnDiskSize() throws {
    let heic = directory.appendingPathComponent("license.heic")
    try writeImage(to: heic, type: .heic)

    let picked = try PickedDocumentNormalizer.normalize(fileURL: heic, capturedAt: capturedAt)

    XCTAssertEqual(picked.mimeType, "image/jpeg")
    XCTAssertEqual(picked.url.pathExtension, "jpg")
    XCTAssertFalse(FileManager.default.fileExists(atPath: heic.path), "the HEIC original is removed")
    let data = try Data(contentsOf: picked.url)
    XCTAssertEqual(picked.sizeBytes, data.count)
    XCTAssertEqual(Array(data.prefix(2)), [0xFF, 0xD8], "JPEG SOI marker")
    XCTAssertTrue(DriverDocumentUploadRequestDTO.allowedContentTypes.contains(picked.mimeType))
    XCTAssertEqual(picked.capturedAt, capturedAt)
  }

  func test_png_and_pdf_passThroughUnchanged() throws {
    let png = directory.appendingPathComponent("registration.png")
    try writeImage(to: png, type: .png)
    let pdf = directory.appendingPathComponent("insurance.pdf")
    let pdfBytes = Data("%PDF-1.4\n%%EOF\n".utf8)
    try pdfBytes.write(to: pdf)

    let pickedPNG = try PickedDocumentNormalizer.normalize(fileURL: png, capturedAt: capturedAt)
    let pickedPDF = try PickedDocumentNormalizer.normalize(fileURL: pdf, capturedAt: capturedAt)

    XCTAssertEqual(pickedPNG.url, png)
    XCTAssertEqual(pickedPNG.mimeType, "image/png")
    XCTAssertEqual(pickedPDF.url, pdf)
    XCTAssertEqual(pickedPDF.mimeType, "application/pdf")
    XCTAssertEqual(pickedPDF.sizeBytes, pdfBytes.count)
  }

  func test_nonImageNonPDF_isRejected() throws {
    let text = directory.appendingPathComponent("notes.txt")
    try Data("hello".utf8).write(to: text)

    XCTAssertThrowsError(try PickedDocumentNormalizer.normalize(fileURL: text, capturedAt: capturedAt)) {
      guard case DocumentPickerClientError.unsupportedType = $0 else {
        return XCTFail("expected unsupportedType, got \($0)")
      }
    }
  }

  func test_emptyFile_isRejected() throws {
    let empty = directory.appendingPathComponent("empty.pdf")
    try Data().write(to: empty)

    XCTAssertThrowsError(try PickedDocumentNormalizer.normalize(fileURL: empty, capturedAt: capturedAt))
  }

  /// Writes a small solid image in `type` with ImageIO.
  private func writeImage(to url: URL, type: UTType) throws {
    let width = 8
    let height = 8
    guard
      let context = CGContext(
        data: nil,
        width: width,
        height: height,
        bitsPerComponent: 8,
        bytesPerRow: 0,
        space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
      )
    else {
      throw XCTSkip("CoreGraphics context unavailable")
    }
    context.setFillColor(red: 0.2, green: 0.6, blue: 0.3, alpha: 1)
    context.fill(CGRect(x: 0, y: 0, width: width, height: height))
    guard
      let image = context.makeImage(),
      let destination = CGImageDestinationCreateWithURL(url as CFURL, type.identifier as CFString, 1, nil)
    else {
      throw XCTSkip("\(type.identifier) encoding unavailable on this host")
    }
    CGImageDestinationAddImage(destination, image, nil)
    guard CGImageDestinationFinalize(destination) else {
      throw XCTSkip("\(type.identifier) encoding unavailable on this host")
    }
  }
}
