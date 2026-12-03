import Foundation
import ComposableArchitecture
import DankDashDomain
import DankDashNetwork

/// Client for the `/customer` realtime namespace. Reducers depend on
/// this struct rather than `SocketIO` directly so TestStore tests
/// substitute typed closures without touching the network.
///
/// The single persistent connection model is per-app-lifecycle: the
/// first `subscribe` opens the socket, subsequent subscribes re-use it,
/// and `disconnect` tears the whole thing down. Cancelling a subscribe
/// stream drops that subscriber but leaves the connection up — the next
/// subscriber finds a warm socket.
///
/// The server joins every `/customer` socket to its user's room on
/// handshake and fans every order event for that user into it; there is
/// no per-order subscribe on the wire. The actor routes each event to the
/// subscribers of its `orderId`.
public struct RealtimeClient: Sendable {
  /// Subscribe to events for one order. The stream yields exactly the
  /// `RealtimeOrderEvent` cases — unknown event names from a future
  /// server release are silently dropped. Cancelling the stream drops
  /// the subscriber.
  public var subscribe: @Sendable (UUID) async -> AsyncThrowingStream<RealtimeOrderEvent, Error>

  /// Finishes every subscriber stream for the order without the caller
  /// holding the stream.
  public var unsubscribe: @Sendable (UUID) async -> Void

  /// Closes the underlying connection and finishes every active stream.
  /// Wired into the root sign-out / account-deletion paths so a socket
  /// authenticated as the previous user never survives an account
  /// switch.
  public var disconnect: @Sendable () async -> Void

  public init(
    subscribe: @Sendable @escaping (UUID) async -> AsyncThrowingStream<RealtimeOrderEvent, Error>,
    unsubscribe: @Sendable @escaping (UUID) async -> Void,
    disconnect: @Sendable @escaping () async -> Void
  ) {
    self.subscribe = subscribe
    self.unsubscribe = unsubscribe
    self.disconnect = disconnect
  }
}

public extension RealtimeClient {
  /// Production binding. Opens a single `SocketManager` against the
  /// `/customer` namespace, JWT in `auth.token`, with SocketIO's built-in
  /// reconnect (exponential backoff capped at 30s) enabled.
  static func live(
    baseURL: URL,
    accessToken: @Sendable @escaping () async throws -> String
  ) -> RealtimeClient {
    let connection = RealtimeSocketConnection(
      baseURL: baseURL,
      accessTokenProvider: accessToken
    )
    return RealtimeClient(
      subscribe: { orderId in await connection.subscribe(orderId: orderId) },
      unsubscribe: { orderId in await connection.unsubscribe(orderId: orderId) },
      disconnect: { await connection.shutdown() }
    )
  }

  /// Test fixture — every subscribe finishes the stream with an
  /// `unimplemented` error so TestStore tests that forget to stub the
  /// dependency fail loudly.
  static let unimplemented = RealtimeClient(
    subscribe: { _ in
      AsyncThrowingStream { continuation in
        continuation.finish(throwing: RealtimeClientError.unimplemented("subscribe"))
      }
    },
    unsubscribe: { _ in },
    disconnect: { }
  )
}

public enum RealtimeClientError: Error, Sendable, Equatable {
  case unimplemented(String)
  case connectionFailed(String)
  case decodingFailed(String)
}

extension RealtimeClientError: LocalizedError {
  /// `EquatableError` prefers `errorDescription`, and the order-tracking
  /// banner renders it verbatim — without this conformance the banner
  /// leaked the raw server payload ("{code = TOKEN_EXPIRED; …}") at the
  /// user. Every realtime failure degrades to the 15s polling fallback,
  /// so the human-facing message says that; the associated detail stays
  /// available for logs.
  public var errorDescription: String? {
    switch self {
    case .unimplemented(let surface):
      return "Realtime dependency not wired: \(surface)"
    case .connectionFailed, .decodingFailed:
      return "Live updates paused — updating every few seconds instead."
    }
  }
}

private enum RealtimeClientKey: DependencyKey {
  static let liveValue: RealtimeClient = .unimplemented
  static let testValue: RealtimeClient = .unimplemented
}

public extension DependencyValues {
  var realtimeClient: RealtimeClient {
    get { self[RealtimeClientKey.self] }
    set { self[RealtimeClientKey.self] = newValue }
  }
}

// MARK: - SocketIO-backed connection

/// Actor that owns the single SocketIO connection and the subscriber
/// registry. Library calls go through ``SocketIOHandle``, which confines
/// them to the library's handle queue; the actor only holds the handle.
actor RealtimeSocketConnection {
  private typealias Continuation = AsyncThrowingStream<RealtimeOrderEvent, Error>.Continuation

  private let baseURL: URL
  private let accessTokenProvider: @Sendable () async throws -> String

  /// Lazily created on first subscribe so the simple case ("user never
  /// opens Orders tab") doesn't open a socket. `nil` again after a
  /// teardown or a failed bootstrap, so the next subscribe retries.
  private var handle: SocketIOHandle?
  /// Bumped by every bootstrap and teardown. Async work started for an
  /// older socket (token fetch, library callbacks) checks it and drops
  /// itself instead of acting on the current one.
  private var generation = 0
  private var isConnected = false
  private var backoff = RealtimeReconnectBackoff()
  private var pendingBootstrap: Task<Void, Never>?

  /// Open subscribers, one entry per `subscribe` call.
  private var subscribers = OrderSubscriptionRegistry<Continuation>()

  /// One token-refresh reconnect per connect cycle (reset on a
  /// successful handshake). Without the guard, an expired *refresh*
  /// token would loop handshake-reject → refresh → reject forever.
  private var hasRetriedAuthThisCycle = false

  init(
    baseURL: URL,
    accessTokenProvider: @Sendable @escaping () async throws -> String
  ) {
    self.baseURL = baseURL
    self.accessTokenProvider = accessTokenProvider
  }

  func subscribe(orderId: UUID) -> AsyncThrowingStream<RealtimeOrderEvent, Error> {
    // Register synchronously on the actor: the termination handler can
    // only ever remove this subscription's own token.
    let (stream, continuation) = AsyncThrowingStream<RealtimeOrderEvent, Error>.makeStream()
    let token = UUID()
    subscribers.insert(token: token, orderId: orderId, value: continuation)
    continuation.onTermination = { [weak self] _ in
      guard let self else { return }
      Task { await self.removeSubscriber(token: token) }
    }
    ensureConnected()
    return stream
  }

  func unsubscribe(orderId: UUID) {
    for continuation in subscribers.removeAll(orderId: orderId) {
      continuation.finish()
    }
  }

  func shutdown() {
    for continuation in subscribers.removeAll() {
      continuation.finish()
    }
    tearDownSocket()
    pendingBootstrap?.cancel()
    pendingBootstrap = nil
    backoff.reset()
  }

  // MARK: - Subscribers

  private func removeSubscriber(token: UUID) {
    subscribers.remove(token: token)
  }

  private func failAll(with error: RealtimeClientError) {
    for continuation in subscribers.removeAll() {
      continuation.finish(throwing: error)
    }
  }

  private func yield(_ event: RealtimeOrderEvent, generation eventGeneration: Int) {
    guard eventGeneration == generation else { return }
    for continuation in subscribers.values(for: event.orderId) {
      continuation.yield(event)
    }
  }

  // MARK: - SocketIO lifecycle

  /// Opens the socket unless one is open or a retry is already scheduled.
  /// After a failed bootstrap the next attempt waits out the backoff, so a
  /// broken token source can't spin a tight reconnect loop.
  private func ensureConnected() {
    guard handle == nil, pendingBootstrap == nil else { return }
    let delay = backoff.delay(from: Date())
    guard delay > 0 else {
      bootstrap()
      return
    }
    pendingBootstrap = Task { [weak self] in
      do {
        try await Task.sleep(for: .seconds(delay))
      } catch {
        return  // Cancelled by shutdown.
      }
      await self?.runPendingBootstrap()
    }
  }

  private func runPendingBootstrap() {
    pendingBootstrap = nil
    guard handle == nil, !subscribers.isEmpty else { return }
    bootstrap()
  }

  private func bootstrap() {
    generation += 1
    let current = generation
    let handle = SocketIOHandle(
      baseURL: baseURL,
      namespace: "/customer",
      queueLabel: "com.dankdash.realtime.customer"
    )
    self.handle = handle
    isConnected = false
    installHandlers(on: handle, generation: current)

    let provider = accessTokenProvider
    Task { [weak self] in
      do {
        let token = try await provider()
        await self?.connect(with: token, generation: current)
      } catch {
        await self?.bootstrapFailed(generation: current, detail: "no access token: \(error)")
      }
    }
  }

  /// A bootstrap that never reached the handshake leaves nothing worth
  /// keeping: drop the socket so the next `ensureConnected` builds a fresh
  /// one (after the backoff), and fail the subscribers so the tracking
  /// screen falls back to polling and resubscribes.
  private func bootstrapFailed(generation failed: Int, detail: String) {
    guard failed == generation else { return }
    tearDownSocket()
    backoff.recordFailure(at: Date())
    failAll(with: .connectionFailed(detail))
  }

  private func tearDownSocket() {
    handle?.disconnect()
    handle = nil
    isConnected = false
    generation += 1
  }

  private func connect(with token: String, generation target: Int) {
    guard target == generation, let handle else { return }
    handle.connect(token: token)
  }

  private func handleConnected(generation connected: Int) {
    guard connected == generation else { return }
    isConnected = true
    hasRetriedAuthThisCycle = false
    backoff.reset()
  }

  private func handleDisconnected(generation disconnected: Int) {
    guard disconnected == generation else { return }
    isConnected = false
  }

  /// `clientEvent: .error` carries everything from handshake rejections
  /// to library-internal emit complaints, so triage before failing
  /// subscriber streams.
  private func handleSocketError(_ detail: String, generation errored: Int) {
    guard errored == generation else { return }
    // Emit-while-disconnected noise: the reconnect machinery is already
    // on it, and the other orders' streams must survive.
    if detail.contains("Tried emitting when not connected") { return }

    guard Self.isAuthRejection(detail) else {
      failAll(with: .connectionFailed(detail))
      return
    }

    guard !hasRetriedAuthThisCycle else {
      // The refreshed token bounced too. The namespace middleware will
      // never accept this socket, and `ensureConnected` only rebuilds when
      // no socket exists, so keeping it would leave realtime dead until
      // sign-out. Treat it like a failed bootstrap: drop the socket, back
      // off, and let the next subscribe build a fresh one with a new token.
      tearDownSocket()
      backoff.recordFailure(at: Date())
      hasRetriedAuthThisCycle = false
      failAll(with: .connectionFailed(detail))
      return
    }

    // The handshake bounced on a stale JWT (the access token outlives
    // its 15-min TTL whenever a tracking screen opens later). Mint a
    // fresh one and reconnect — the new connect payload replaces the
    // library's stored one, so its own auto-reconnects carry the new
    // token from here on.
    hasRetriedAuthThisCycle = true
    let provider = accessTokenProvider
    let current = generation
    Task { [weak self] in
      do {
        let token = try await provider()
        await self?.connect(with: token, generation: current)
      } catch {
        await self?.bootstrapFailed(generation: current, detail: "token refresh failed: \(error)")
      }
    }
  }

  /// The `/customer` middleware rejects with exactly these codes
  /// (`apps/realtime/src/io/auth-middleware.ts`); all three are curable
  /// by handing the handshake a freshly-refreshed token.
  private static func isAuthRejection(_ detail: String) -> Bool {
    detail.contains("TOKEN_EXPIRED")
      || detail.contains("TOKEN_INVALID")
      || detail.contains("UNAUTHENTICATED")
  }

  // MARK: - SocketIO handlers

  private func installHandlers(on socketHandle: SocketIOHandle, generation current: Int) {
    socketHandle.on(.connect) { [weak self] _ in
      guard let self else { return }
      Task { await self.handleConnected(generation: current) }
    }
    socketHandle.on(.disconnect) { [weak self] _ in
      guard let self else { return }
      Task { await self.handleDisconnected(generation: current) }
    }
    socketHandle.on(.error) { [weak self] data in
      guard let self else { return }
      let detail = data.first.map { "\($0)" } ?? "unknown"
      Task { await self.handleSocketError(detail, generation: current) }
    }
    // Server emits the ETA refresh as `customer:eta_updated` (see
    // packages/realtime-events REALTIME_EVENT_TYPES). There is no
    // `order:driver_assigned` event — driver assignment arrives as a
    // `order:status_changed` → `driver_assigned`, and OrderTracking
    // self-heals the driver profile with a one-shot detail refetch.
    for eventName in ["order:status_changed", "driver:location", "customer:eta_updated"] {
      socketHandle.on(eventName) { [weak self] data in
        self?.route(eventName: eventName, data: data, generation: current)
      }
    }
  }

  private nonisolated func route(eventName: String, data: [Any], generation current: Int) {
    guard let dict = data.first as? [String: Any] else { return }
    guard let payload = try? JSONSerialization.data(withJSONObject: dict) else { return }
    guard let event = RealtimeEventParser.parse(name: eventName, payload: payload) else { return }
    Task { [weak self] in await self?.yield(event, generation: current) }
  }

  // MARK: - Test hooks

  var subscriberCount: Int { subscribers.count }

  /// Whether a socket is held (open or connecting).
  var hasSocket: Bool { handle != nil }

  /// Feeds `detail` through the `clientEvent: .error` path of the current
  /// socket, as the library would.
  func simulateSocketError(_ detail: String) {
    handleSocketError(detail, generation: generation)
  }
}

// MARK: - Parser

/// Pure decoder from `(event name, JSON bytes)` to a `RealtimeOrderEvent`.
/// Lifted out of the actor so it can be tested without touching SocketIO.
enum RealtimeEventParser {
  static func parse(name: String, payload: Data) -> RealtimeOrderEvent? {
    let decoder = JSONDecoder()
    // The server stamps timestamps with JS `Date.toISOString()`, which
    // always carries fractional seconds (`...:00.000Z`). `.iso8601` uses
    // a formatter without `.withFractionalSeconds`, so it rejects every
    // real payload — decode both shapes defensively.
    decoder.dateDecodingStrategy = .custom { decoder in
      let raw = try decoder.singleValueContainer().decode(String.self)
      guard let date = Self.parseTimestamp(raw) else {
        throw DecodingError.dataCorrupted(
          .init(codingPath: decoder.codingPath, debugDescription: "unparseable ISO-8601 timestamp: \(raw)")
        )
      }
      return date
    }
    switch name {
    case "order:status_changed":
      guard let dto = try? decoder.decode(StatusChangedDTO.self, from: payload) else { return nil }
      guard let orderId = UUID(uuidString: dto.orderId) else { return nil }
      guard let status = OrderStatus(rawValue: dto.toStatus) else { return nil }
      return .statusChanged(orderId: orderId, status: status, occurredAt: dto.changedAt)

    case "driver:location":
      guard let dto = try? decoder.decode(DriverLocationDTO.self, from: payload) else { return nil }
      guard let orderId = UUID(uuidString: dto.orderId) else { return nil }
      let coordinate = Coordinate(latitude: dto.lat, longitude: dto.lng)
      return .driverLocation(orderId: orderId, coordinate: coordinate, capturedAt: dto.recordedAt)

    case "customer:eta_updated":
      guard let dto = try? decoder.decode(EtaUpdatedDTO.self, from: payload) else { return nil }
      guard let orderId = UUID(uuidString: dto.orderId) else { return nil }
      // Wire carries seconds; the UI renders whole minutes.
      let etaMinutes = Int((dto.etaSeconds / 60).rounded())
      return .etaUpdated(orderId: orderId, etaMinutes: etaMinutes, updatedAt: dto.computedAt)

    default:
      return nil
    }
  }

  // `formatOptions` is set once at init and never mutated, and
  // `date(from:)` is safe for concurrent reads — so sharing a single
  // formatter across the socket callback threads is sound.
  private nonisolated(unsafe) static let iso8601Fractional: ISO8601DateFormatter = {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return formatter
  }()

  private nonisolated(unsafe) static let iso8601Plain: ISO8601DateFormatter = {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime]
    return formatter
  }()

  private static func parseTimestamp(_ raw: String) -> Date? {
    iso8601Fractional.date(from: raw) ?? iso8601Plain.date(from: raw)
  }

  /// Mirrors `orderStatusChangedPayloadSchema` in `packages/realtime-events`.
  /// Extra wire fields (customerId, dispensaryId, driverId, fromStatus,
  /// envelopeId) are intentionally unmapped — `JSONDecoder` ignores keys
  /// absent from the type.
  struct StatusChangedDTO: Decodable {
    let orderId: String
    let toStatus: String
    let changedAt: Date
  }

  /// Mirrors `driverLocationPayloadSchema`.
  struct DriverLocationDTO: Decodable {
    let orderId: String
    let lat: Double
    let lng: Double
    let recordedAt: Date
  }

  /// Mirrors `customerEtaUpdatedPayloadSchema`.
  struct EtaUpdatedDTO: Decodable {
    let orderId: String
    let etaSeconds: Double
    let computedAt: Date
  }
}
