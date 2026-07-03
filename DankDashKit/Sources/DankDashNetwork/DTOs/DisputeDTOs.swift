import Foundation
import DankDashDomain

/// Request body for `POST /v1/orders/:id/dispute`. Mirrors the server's
/// `OpenDisputeRequestSchema` (`category`, `description`). Both fields are
/// required, so no `encodeIfPresent` dance is needed here.
public struct OpenDisputeRequestDTO: Encodable, Sendable, Equatable {
  public let category: String
  public let description: String

  public init(category: String, description: String) {
    self.category = category
    self.description = description
  }
}

/// Wire shape for the server `DisputeResponse`. Only the fields the consumer
/// surface reads are declared — `Decodable` ignores the extra columns
/// (dispensaryId, resolutionRefundId, resolvedByUserId, updatedAt) the API
/// also sends.
public struct DisputeResponseDTO: Decodable, Sendable, Equatable {
  public let id: String
  public let orderId: String
  public let category: String
  public let description: String
  public let status: String
  public let resolutionNote: String?
  public let resolvedAt: String?
  public let createdAt: String

  public init(
    id: String,
    orderId: String,
    category: String,
    description: String,
    status: String,
    resolutionNote: String?,
    resolvedAt: String?,
    createdAt: String
  ) {
    self.id = id
    self.orderId = orderId
    self.category = category
    self.description = description
    self.status = status
    self.resolutionNote = resolutionNote
    self.resolvedAt = resolvedAt
    self.createdAt = createdAt
  }
}

public extension DisputeResponseDTO {
  /// Lossy projection. Returns nil for any malformed scalar — the reducer
  /// treats a malformed dispute the same as "no dispute", so a bad payload
  /// never crashes the tracking screen.
  func toDomain() -> OrderDispute? {
    guard
      let parsedID = CatalogWire.parseUUID(id),
      let parsedOrderID = CatalogWire.parseUUID(orderId),
      let parsedCategory = DisputeCategory(rawValue: category),
      let parsedStatus = DisputeStatus(rawValue: status),
      let parsedCreatedAt = CatalogWire.parseISO8601(createdAt)
    else { return nil }
    let parsedResolvedAt = resolvedAt.flatMap(CatalogWire.parseISO8601)
    return OrderDispute(
      id: parsedID,
      orderId: parsedOrderID,
      category: parsedCategory,
      description: description,
      status: parsedStatus,
      resolutionNote: resolutionNote,
      resolvedAt: parsedResolvedAt,
      createdAt: parsedCreatedAt
    )
  }
}

/// `{ dispute: DisputeResponse }` envelope returned by the open + get
/// endpoints.
public struct DisputeEnvelopeDTO: Decodable, Sendable, Equatable {
  public let dispute: DisputeResponseDTO

  public init(dispute: DisputeResponseDTO) {
    self.dispute = dispute
  }
}
