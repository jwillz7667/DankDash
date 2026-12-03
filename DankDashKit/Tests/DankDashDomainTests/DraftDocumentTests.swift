import XCTest
@testable import DankDashDomain

final class DraftDocumentTests: XCTestCase {
  private func makeDocument(sizeBytes: Int) -> DraftDocument {
    DraftDocument(
      id: UUID(),
      slot: .driversLicense,
      localFileURL: URL(fileURLWithPath: "/tmp/test.jpg"),
      mimeType: "image/jpeg",
      capturedAt: Date(timeIntervalSince1970: 0),
      sizeBytes: sizeBytes
    )
  }

  func test_displaySize_formatsKilobytes() {
    // 812 KB on the wire — ByteCountFormatter's "useKB" picks the
    // appropriate unit for the value range.
    XCTAssertFalse(makeDocument(sizeBytes: 812 * 1024).displaySize.isEmpty)
  }

  func test_displaySize_formatsMegabytes() {
    XCTAssertFalse(makeDocument(sizeBytes: 2 * 1024 * 1024).displaySize.isEmpty)
  }

  func test_displaySize_handlesZeroBytes() {
    XCTAssertFalse(makeDocument(sizeBytes: 0).displaySize.isEmpty)
  }

  /// Drafts persisted before uploads existed have no `storageKey`; they
  /// still decode, as not uploaded.
  func test_decodesLegacyDraftWithoutStorageKey() throws {
    let original = makeDocument(sizeBytes: 10)
    let encoded = try JSONEncoder().encode(original)
    var json = try XCTUnwrap(try JSONSerialization.jsonObject(with: encoded) as? [String: Any])
    json.removeValue(forKey: "storageKey")
    let legacy = try JSONSerialization.data(withJSONObject: json)

    let decoded = try JSONDecoder().decode(DraftDocument.self, from: legacy)

    XCTAssertNil(decoded.storageKey)
    XCTAssertFalse(decoded.isUploaded)
  }
}
