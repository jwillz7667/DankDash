import XCTest
import Foundation
import ComposableArchitecture
import DankDashDomain
@testable import DankDashFeatures

/// M-23: realtime bootstrap recovery and per-subscription bookkeeping.
final class RealtimeConnectionTests: XCTestCase {
  private let baseURL = URL(string: "http://127.0.0.1:9")!

  // MARK: - OrderSubscriptionRegistry

  func test_registry_staleTerminationOnlyRemovesItsOwnSubscription() {
    var registry = OrderSubscriptionRegistry<String>()
    let orderId = UUID()
    let first = UUID()
    let second = UUID()
    registry.insert(token: first, orderId: orderId, value: "first")
    registry.insert(token: second, orderId: orderId, value: "second")

    // The first stream terminates after the second subscribed.
    XCTAssertEqual(registry.remove(token: first), "first")

    XCTAssertEqual(registry.values(for: orderId), ["second"], "the live subscriber survives")
    XCTAssertNil(registry.remove(token: first), "a repeated termination is a no-op")
  }

  func test_registry_routesByOrderAndRemovesPerOrder() {
    var registry = OrderSubscriptionRegistry<String>()
    let a = UUID()
    let b = UUID()
    registry.insert(token: UUID(), orderId: a, value: "a1")
    registry.insert(token: UUID(), orderId: a, value: "a2")
    registry.insert(token: UUID(), orderId: b, value: "b1")

    XCTAssertEqual(Set(registry.values(for: a)), ["a1", "a2"])
    XCTAssertEqual(Set(registry.removeAll(orderId: a)), ["a1", "a2"])
    XCTAssertEqual(registry.values(for: b), ["b1"])
    XCTAssertEqual(registry.removeAll(), ["b1"])
    XCTAssertTrue(registry.isEmpty)
  }

  // MARK: - RealtimeReconnectBackoff

  func test_backoff_growsExponentiallyAndCapsAndResets() {
    var backoff = RealtimeReconnectBackoff()
    let now = Date(timeIntervalSince1970: 1_700_000_000)
    XCTAssertEqual(backoff.delay(from: now), 0, "no failure yet: bootstrap immediately")

    backoff.recordFailure(at: now)
    XCTAssertEqual(backoff.delay(from: now), 1)
    backoff.recordFailure(at: now)
    XCTAssertEqual(backoff.delay(from: now), 2)
    backoff.recordFailure(at: now)
    XCTAssertEqual(backoff.delay(from: now), 4)
    for _ in 0..<10 { backoff.recordFailure(at: now) }
    XCTAssertEqual(backoff.delay(from: now), RealtimeReconnectBackoff.maxDelay)
    XCTAssertEqual(backoff.delay(from: now.addingTimeInterval(31)), 0)

    backoff.reset()
    XCTAssertEqual(backoff.delay(from: now), 0)
  }

  // MARK: - Customer connection

  /// Before the fix a failed token fetch left `manager` set, and since a
  /// bootstrap only ran when `manager == nil`, the socket stayed dead for
  /// the rest of the session. Now the next subscribe bootstraps again.
  func test_customerConnection_bootstrapFailure_nextSubscribeRetries() async throws {
    let attempts = LockIsolated(0)
    let connection = RealtimeSocketConnection(baseURL: baseURL) {
      attempts.withValue { $0 += 1 }
      throw URLError(.userAuthenticationRequired)
    }

    let first = await connection.subscribe(orderId: UUID())
    do {
      for try await _ in first {}
      XCTFail("expected the stream to fail")
    } catch let error as RealtimeClientError {
      guard case .connectionFailed = error else { return XCTFail("unexpected \(error)") }
    }
    XCTAssertEqual(attempts.value, 1)

    // Inside the 1s backoff: the retry is scheduled, not skipped.
    let second = await connection.subscribe(orderId: UUID())
    try await waitUntil { attempts.value == 2 }
    do {
      for try await _ in second {}
    } catch {
      XCTAssertTrue(error is RealtimeClientError, "the retry fails the same way: \(error)")
    }
    await connection.shutdown()
  }

  func test_customerConnection_terminatingOneSubscriptionKeepsTheOther() async throws {
    let connection = RealtimeSocketConnection(baseURL: baseURL) {
      // Token fetch never completes: the test only exercises bookkeeping.
      try await Task.sleep(for: .seconds(60))
      return "token"
    }
    let orderId = UUID()
    let first = await connection.subscribe(orderId: orderId)
    let second = await connection.subscribe(orderId: orderId)
    let subscriberCount = await connection.subscriberCount
    XCTAssertEqual(subscriberCount, 2)

    let firstReader = Task {
      do {
        for try await _ in first {}
      } catch {
        XCTFail("a cancelled reader ends without an error, got \(error)")
      }
    }
    firstReader.cancel()
    try await waitUntil { await connection.subscriberCount == 1 }

    await connection.shutdown()
    var iterator = second.makeAsyncIterator()
    let next = try await iterator.next()
    XCTAssertNil(next, "shutdown finishes the surviving stream")
  }

  // MARK: - Driver connection

  func test_driverConnection_bootstrapFailure_retriesWhileSubscribed() async throws {
    let attempts = LockIsolated(0)
    let connection = DriverRealtimeConnection(baseURL: baseURL) {
      attempts.withValue { $0 += 1 }
      throw URLError(.userAuthenticationRequired)
    }

    let events = await connection.dispatchEvents()
    try await waitUntil { attempts.value >= 2 }
    let subscriberCount = await connection.subscriberCount
    XCTAssertEqual(subscriberCount, 1, "the subscriber stays open across the retry")

    await connection.shutdown()
    for await _ in events {}
  }

  // MARK: - Helpers

  private func waitUntil(
    timeout: TimeInterval = 5,
    _ condition: @Sendable () async -> Bool
  ) async throws {
    let deadline = Date().addingTimeInterval(timeout)
    while !(await condition()) {
      if Date() > deadline {
        XCTFail("condition not met within \(timeout)s")
        return
      }
      try await Task.sleep(for: .milliseconds(20))
    }
  }
}
