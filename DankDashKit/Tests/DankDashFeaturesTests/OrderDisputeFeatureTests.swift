import XCTest
import ComposableArchitecture
import DankDashDomain
@testable import DankDashFeatures

/// Report-an-issue (dispute) flow on ``OrderTrackingFeature``. Mirrors the
/// rating-submit tests: presentation gating, the in-flight/loaded lifecycle,
/// input trimming, the optimistic flip to `.disputed`, and the failure path.
@MainActor
final class OrderDisputeFeatureTests: XCTestCase {
  private let fixedNow = Date(timeIntervalSinceReferenceDate: 1_000_000)

  func test_reportIssueTapped_onDeliveredOrder_presentsSheet() async {
    let orderId = UUID()
    let store = TestStore(
      initialState: OrderTrackingFeature.State(
        orderId: orderId,
        order: makeOrder(id: orderId, status: .delivered)
      )
    ) {
      OrderTrackingFeature()
    }

    await store.send(.reportIssueTapped) {
      $0.reportIssuePresented = true
    }
  }

  func test_reportIssueTapped_onNonDeliveredOrder_isNoOp() async {
    let orderId = UUID()
    let store = TestStore(
      initialState: OrderTrackingFeature.State(
        orderId: orderId,
        order: makeOrder(id: orderId, status: .enRouteDropoff)
      )
    ) {
      OrderTrackingFeature()
    }

    // canReportIssue is false, so the tap does nothing.
    await store.send(.reportIssueTapped)
  }

  func test_submitDispute_success_recordsDispute_dismissesSheet_flipsToDisputed() async {
    let orderId = UUID()
    let delivered = makeOrder(id: orderId, status: .delivered)
    let probe = DisputeProbe()
    let dispute = OrderDispute(
      id: UUID(),
      orderId: orderId,
      category: .missingItem,
      description: "A pre-roll was missing.",
      status: .open,
      createdAt: fixedNow
    )

    let store = TestStore(
      initialState: OrderTrackingFeature.State(
        orderId: orderId,
        order: delivered,
        reportIssuePresented: true,
        disputeCategory: .missingItem,
        disputeDescription: "  A pre-roll was missing.  "
      )
    ) {
      OrderTrackingFeature()
    } withDependencies: {
      $0.date = .constant(fixedNow)
      $0.ordersAPIClient.openDispute = { id, input in
        await probe.record(orderId: id, input: input)
        return dispute
      }
    }

    await store.send(.submitDisputeTapped) {
      $0.isSubmittingDispute = true
    }
    await store.receive(\.disputeSubmitted.success) {
      $0.isSubmittingDispute = false
      $0.dispute = dispute
      $0.reportIssuePresented = false
      $0.disputeDescription = ""
      $0.order = delivered.withStatus(.disputed, at: self.fixedNow)
    }

    let observed = await probe.snapshot()
    XCTAssertEqual(observed?.orderId, orderId)
    XCTAssertEqual(observed?.input.category, .missingItem)
    // Description is trimmed before it goes on the wire.
    XCTAssertEqual(observed?.input.description, "A pre-roll was missing.")
  }

  func test_submitDispute_failure_surfacesError_keepsSheetOpen() async {
    let orderId = UUID()
    let delivered = makeOrder(id: orderId, status: .delivered)

    struct StubError: LocalizedError {
      var errorDescription: String? { "Reporting window has closed" }
    }

    let store = TestStore(
      initialState: OrderTrackingFeature.State(
        orderId: orderId,
        order: delivered,
        reportIssuePresented: true,
        disputeDescription: "Wrong item delivered."
      )
    ) {
      OrderTrackingFeature()
    } withDependencies: {
      $0.ordersAPIClient.openDispute = { _, _ in throw StubError() }
    }

    await store.send(.submitDisputeTapped) {
      $0.isSubmittingDispute = true
    }
    await store.receive(\.disputeSubmitted.failure) {
      $0.isSubmittingDispute = false
      $0.disputeError = "Reporting window has closed"
      // Sheet stays open so the user can retry; order is untouched.
      XCTAssertTrue($0.reportIssuePresented)
      XCTAssertEqual($0.order?.status, .delivered)
    }
  }

  func test_submitDispute_blankDescription_isNoOp() async {
    let orderId = UUID()
    let store = TestStore(
      initialState: OrderTrackingFeature.State(
        orderId: orderId,
        order: makeOrder(id: orderId, status: .delivered),
        reportIssuePresented: true,
        disputeDescription: "   "
      )
    ) {
      OrderTrackingFeature()
    }

    // canSubmitDispute is false for a whitespace-only description.
    await store.send(.submitDisputeTapped)
  }

  func test_canReportIssue_falseOnceDisputeExists() {
    let orderId = UUID()
    let dispute = OrderDispute(
      id: UUID(),
      orderId: orderId,
      category: .quality,
      description: "Flower was dry.",
      status: .open,
      createdAt: fixedNow
    )
    let state = OrderTrackingFeature.State(
      orderId: orderId,
      order: makeOrder(id: orderId, status: .delivered),
      dispute: dispute
    )
    XCTAssertFalse(state.canReportIssue)
  }
}

private actor DisputeProbe {
  struct Observation {
    let orderId: UUID
    let input: OpenDisputeInput
  }
  private var observation: Observation?

  func record(orderId: UUID, input: OpenDisputeInput) {
    observation = Observation(orderId: orderId, input: input)
  }

  func snapshot() -> Observation? { observation }
}

private func makeOrder(id: UUID, status: OrderStatus) -> Order {
  Order(
    id: id,
    shortCode: "DD-1234",
    userId: UUID(),
    dispensaryId: UUID(),
    deliveryAddressId: UUID(),
    status: status,
    subtotalCents: 5_000,
    cannabisTaxCents: 500,
    salesTaxCents: 350,
    deliveryFeeCents: 599,
    driverTipCents: 0,
    discountCents: 0,
    totalCents: 6_449,
    items: [],
    placedAt: Date(timeIntervalSinceReferenceDate: 0),
    statusChangedAt: Date(timeIntervalSinceReferenceDate: 0),
    createdAt: Date(timeIntervalSinceReferenceDate: 0),
    updatedAt: Date(timeIntervalSinceReferenceDate: 0)
  )
}
