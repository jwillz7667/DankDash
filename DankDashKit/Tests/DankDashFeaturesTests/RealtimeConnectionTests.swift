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

  /// M-23 via the auth path: a second auth rejection in one cycle used to
  /// fail the streams but keep the rejected socket, and `ensureConnected`
  /// only rebuilds when no socket exists, so every later subscribe was a
  /// no-op until sign-out. Now the socket is dropped and rebuilt with a
  /// fresh token after the backoff.
  func test_customerConnection_repeatedAuthRejection_dropsSocketAndNextSubscribeRebuilds() async throws {
    let tokenFetches = LockIsolated(0)
    let connection = RealtimeSocketConnection(baseURL: baseURL) {
      tokenFetches.withValue { $0 += 1 }
      return "token-\(tokenFetches.value)"
    }

    // Held for the whole test: dropping a stream terminates it, and a
    // scheduled rebuild only runs while someone is subscribed.
    let first = await connection.subscribe(orderId: UUID())
    try await waitUntil { tokenFetches.value == 1 }

    await connection.simulateSocketError("TOKEN_EXPIRED")
    try await waitUntil { tokenFetches.value == 2 }
    let keptAfterFirstRejection = await connection.hasSocket
    XCTAssertTrue(keptAfterFirstRejection, "the first rejection reconnects the same socket with a fresh token")

    await connection.simulateSocketError("TOKEN_EXPIRED")
    let keptAfterSecondRejection = await connection.hasSocket
    XCTAssertFalse(keptAfterSecondRejection, "a socket the middleware keeps rejecting is dropped")

    let second = await connection.subscribe(orderId: UUID())
    try await waitUntil { tokenFetches.value == 3 }
    let rebuilt = await connection.hasSocket
    XCTAssertTrue(rebuilt, "the next subscribe builds a fresh socket after the backoff")
    await connection.shutdown()
    withExtendedLifetime((first, second)) {}
  }

  // MARK: - Driver connection

  func test_driverConnection_repeatedAuthRejection_rebuildsWhileSubscribed() async throws {
    let tokenFetches = LockIsolated(0)
    let connection = DriverRealtimeConnection(baseURL: baseURL) {
      tokenFetches.withValue { $0 += 1 }
      return "token-\(tokenFetches.value)"
    }

    let events = await connection.dispatchEvents()
    try await waitUntil { tokenFetches.value == 1 }

    await connection.simulateSocketError("TOKEN_INVALID")
    try await waitUntil { tokenFetches.value == 2 }

    await connection.simulateSocketError("TOKEN_INVALID")
    let keptAfterSecondRejection = await connection.hasSocket
    XCTAssertFalse(keptAfterSecondRejection, "a socket the middleware keeps rejecting is dropped")
    let subscribers = await connection.subscriberCount
    XCTAssertEqual(subscribers, 1, "the subscriber stays open across the rebuild")

    // No new publish or subscribe needed: the retry is scheduled.
    try await waitUntil { tokenFetches.value == 3 }
    let rebuilt = await connection.hasSocket
    XCTAssertTrue(rebuilt)

    await connection.shutdown()
    for await _ in events {}
  }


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
