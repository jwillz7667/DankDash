import Foundation

/// What a customer is reporting when they open a dispute on a delivered
/// order. Mirrors the `dispute_category` enum in
/// `packages/db/src/schema/enums.ts` — raw values are the snake_case wire
/// strings. `other` is the catch-all; the free-text description carries the
/// specifics regardless of category.
public enum DisputeCategory: String, Hashable, Sendable, CaseIterable, Codable {
  case missingItem = "missing_item"
  case wrongItem = "wrong_item"
  case quality
  case late
  case other

  /// Human label for the category picker.
  public var displayLabel: String {
    switch self {
    case .missingItem: "Missing item"
    case .wrongItem: "Wrong item"
    case .quality: "Quality issue"
    case .late: "Late delivery"
    case .other: "Something else"
    }
  }
}

/// Lifecycle of a dispute. Mirrors the `dispute_status` enum. `open` on
/// creation; a vendor/admin resolves it to `resolvedRefund` (a refund was
/// issued) or `resolvedNoAction` (reviewed, no refund). `withdrawn` is
/// reserved for a future consumer-withdraw path.
public enum DisputeStatus: String, Hashable, Sendable, CaseIterable, Codable {
  case open
  case resolvedRefund = "resolved_refund"
  case resolvedNoAction = "resolved_no_action"
  case withdrawn

  public var isResolved: Bool { self != .open }

  public var displayLabel: String {
    switch self {
    case .open: "Under review"
    case .resolvedRefund: "Refund issued"
    case .resolvedNoAction: "Reviewed — no action"
    case .withdrawn: "Withdrawn"
    }
  }
}

/// A customer-reported issue on a delivered order. Domain projection of the
/// server `DisputeResponse`; the network DTO decodes more columns but the
/// consumer surface only needs these.
public struct OrderDispute: Equatable, Sendable, Identifiable {
  public let id: UUID
  public let orderId: UUID
  public let category: DisputeCategory
  public let description: String
  public let status: DisputeStatus
  public let resolutionNote: String?
  public let resolvedAt: Date?
  public let createdAt: Date

  public init(
    id: UUID,
    orderId: UUID,
    category: DisputeCategory,
    description: String,
    status: DisputeStatus,
    resolutionNote: String? = nil,
    resolvedAt: Date? = nil,
    createdAt: Date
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
