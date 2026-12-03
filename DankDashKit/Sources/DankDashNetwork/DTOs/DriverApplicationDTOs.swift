import Foundation
import DankDashDomain

/// Body for `POST /v1/driver/applications/document-uploads`. The server
/// answers with a presigned PUT into the private bucket, signed for
/// exactly `contentLength` bytes (max 10 MiB).
public struct DriverDocumentUploadRequestDTO: Encodable, Sendable, Equatable {
  /// Content types the server accepts for onboarding documents.
  public static let allowedContentTypes: Set<String> = ["image/jpeg", "image/png", "application/pdf"]
  /// Server-side ceiling (10 MiB).
  public static let maxContentLength = 10 * 1024 * 1024

  public let kind: String
  public let contentType: String
  public let contentLength: Int

  public init(slot: DocumentSlot, contentType: String, contentLength: Int) {
    self.kind = slot.uploadKind
    self.contentType = contentType
    self.contentLength = contentLength
  }
}

/// Response of `POST /v1/driver/applications/document-uploads`.
public struct DriverDocumentUploadResponseDTO: Decodable, Sendable, Equatable {
  public let uploadUrl: String
  public let key: String
  public let expiresAt: String

  public init(uploadUrl: String, key: String, expiresAt: String) {
    self.uploadUrl = uploadUrl
    self.key = key
    self.expiresAt = expiresAt
  }
}

/// Document attached to a driver application. `kind` is the wire-side
/// document-kind discriminator (matches the iOS `DocumentSlot` raw
/// values: `drivers_license`, `vehicle_insurance`, `vehicle_registration`).
/// `storageKey` is the object key the presigned upload returned; the
/// server checks its prefix, existence and size before persisting it.
public struct DriverApplicationDocumentDTO: Encodable, Sendable, Equatable {
  public let kind: String
  public let storageKey: String
  public let mimeType: String
  public let sizeBytes: Int

  public init(kind: DocumentSlot, storageKey: String, mimeType: String, sizeBytes: Int) {
    self.kind = kind.rawValue
    self.storageKey = storageKey
    self.mimeType = mimeType
    self.sizeBytes = sizeBytes
  }
}

/// Body for `POST /v1/driver/applications`. Phase 19 ships the iOS
/// half; the backend endpoint is documented as deferred. The DTO is
/// future-proofed against the 404-fallback path — on a 404 the iOS
/// reducer surfaces "queued for review", and once the endpoint lands
/// this same DTO is what gets POSTed.
public struct DriverApplicationRequestDTO: Encodable, Sendable, Equatable {
  public let vehicleMake: String
  public let vehicleModel: String
  public let vehicleYear: Int
  public let vehiclePlate: String
  public let vehicleColor: String
  public let licenseNumber: String
  public let documents: [DriverApplicationDocumentDTO]

  public init(
    vehicleMake: String,
    vehicleModel: String,
    vehicleYear: Int,
    vehiclePlate: String,
    vehicleColor: String,
    licenseNumber: String,
    documents: [DriverApplicationDocumentDTO]
  ) {
    self.vehicleMake = vehicleMake
    self.vehicleModel = vehicleModel
    self.vehicleYear = vehicleYear
    self.vehiclePlate = vehiclePlate
    self.vehicleColor = vehicleColor
    self.licenseNumber = licenseNumber
    self.documents = documents
  }
}

public extension DriverApplicationRequestDTO {
  /// Constructs a wire-ready request from an iOS-side draft. Returns
  /// nil if the draft isn't `isReadyToSubmit` (which includes every
  /// document having been uploaded) — by then the review screen's
  /// "Submit" button should be disabled, so a nil here is a logic bug
  /// worth catching at the boundary.
  static func from(_ draft: DriverApplicationDraft) -> DriverApplicationRequestDTO? {
    guard draft.isReadyToSubmit else { return nil }
    guard
      let make = draft.vehicle.make,
      let model = draft.vehicle.model,
      let year = draft.vehicle.year,
      let plate = draft.vehicle.plate,
      let color = draft.vehicle.color
    else { return nil }

    var documents: [DriverApplicationDocumentDTO] = []
    documents.reserveCapacity(draft.documents.count)
    for slot in DocumentSlot.allCases {
      // Never send a local filename as a storage key: a document without a
      // server key was not uploaded.
      guard let doc = draft.documents[slot], let storageKey = doc.storageKey else { return nil }
      documents.append(
        DriverApplicationDocumentDTO(
          kind: slot,
          storageKey: storageKey,
          mimeType: doc.mimeType,
          sizeBytes: doc.sizeBytes
        )
      )
    }

    return DriverApplicationRequestDTO(
      vehicleMake: make,
      vehicleModel: model,
      vehicleYear: year,
      vehiclePlate: plate,
      vehicleColor: color,
      licenseNumber: draft.licenseNumber,
      documents: documents
    )
  }
}

/// Wire response from `POST /v1/driver/applications`. Carries the
/// queue position + the driver-id created by the admin-side review
/// flow once approved. Until the endpoint lands, this DTO is unused
/// but the type lives here so the reducer's success path compiles.
public struct DriverApplicationResponseDTO: Decodable, Sendable, Equatable {
  public let applicationId: String
  public let status: String
  public let queuePosition: Int?

  public init(applicationId: String, status: String, queuePosition: Int?) {
    self.applicationId = applicationId
    self.status = status
    self.queuePosition = queuePosition
  }
}
