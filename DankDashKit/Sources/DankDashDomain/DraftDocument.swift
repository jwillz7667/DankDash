import Foundation

/// One document a driver attached during onboarding (driver's license,
/// insurance, registration). Restricted data: the image is a government
/// ID or an insurance record.
///
/// Lifecycle: the picked file is staged in the app sandbox by
/// ``DocumentDraftStore`` (complete file protection, excluded from
/// backups), uploaded to the private bucket through a presigned PUT, and
/// deleted from the device as soon as the upload is acknowledged.
/// `storageKey` is the server-issued object key and is `nil` until that
/// acknowledgement; only a document with a key counts as uploaded.
/// After upload `localFileURL` is a historical path whose file no longer
/// exists. `sizeBytes` is captured at pick time so the review screen can
/// render "2.4 MB" without re-reading the file.
public struct DraftDocument: Identifiable, Hashable, Sendable, Codable {
  public let id: UUID
  public let slot: DocumentSlot
  public let localFileURL: URL
  public let mimeType: String
  public let capturedAt: Date
  public let sizeBytes: Int
  /// Object key under `drivers/<userId>/documents/` returned by
  /// `POST /v1/driver/applications/document-uploads`, set once the
  /// presigned PUT succeeded.
  public var storageKey: String?

  public init(
    id: UUID,
    slot: DocumentSlot,
    localFileURL: URL,
    mimeType: String,
    capturedAt: Date,
    sizeBytes: Int,
    storageKey: String? = nil
  ) {
    self.id = id
    self.slot = slot
    self.localFileURL = localFileURL
    self.mimeType = mimeType
    self.capturedAt = capturedAt
    self.sizeBytes = sizeBytes
    self.storageKey = storageKey
  }

  /// True once the server has the file.
  public var isUploaded: Bool { storageKey != nil }

  /// Human-readable size for the review row ("2.4 MB" / "812 KB").
  public var displaySize: String {
    let formatter = ByteCountFormatter()
    formatter.allowedUnits = [.useKB, .useMB]
    formatter.countStyle = .file
    return formatter.string(fromByteCount: Int64(sizeBytes))
  }
}
