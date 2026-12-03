import Foundation
import ComposableArchitecture
import DankDashDomain
import DankDashNetwork

/// Client for the `/driver` realtime namespace. Two responsibilities,
/// both delivery-scoped (one active route at a time):
///
///   1. **Publish** the driver's live location at ≤1Hz so the customer's
///      tracking map animates in real time. The server resolves the
///      active delivery from the JWT `sub` and rate-limits to ~1/sec,
///      so the client just streams `driver:location:update {lat, lng}`.
///   2. **Observe** `order:status_changed` for this driver's orders. The
///      driver socket auto-joins `driverRoom(driverId)` server-side on
///      handshake, so status fan-out for any of the driver's orders
///      arrives without a per-order subscribe. The reducer filters the
///      stream by the route it currently owns.
///
/// The `driverId` is intentionally OMITTED from the handshake — the
/// `/driver` auth middleware self-resolves it from `claims.sub`, so the
/// client only carries the access token (mirrors ``RealtimeClient``).
///
/// `SocketManager` / `SocketIOClient` are not `Sendable` and must only be
/// touched on the library's handle queue; the live binding keeps them in
/// a ``SocketIOHandle`` owned by ``DriverRealtimeConnection`` (an actor)
/// and exposes only the closures below.
public struct DriverRealtimeClient: Sendable {
  /// Emit one location fix. The connection opens lazily on the first
  /// call and throttles to ≤1Hz; fixes arriving faster than that are
  /// dropped client-side (the server rate-limits too). No-op until the
  /// socket reaches `.connected`.
  public var publishLocation: @Sendable (Coordinate) async -> Void

  /// Stream of status changes for this driver's orders. Opening the
  /// stream connects the socket if it isn't already up. Yields every
  /// `order:status_changed` the driver room receives; the consumer
  /// filters by the order it cares about. Cancelling the stream drops
  /// the subscriber but leaves the socket up for the location publisher.
  public var events: @Sendable () async -> AsyncStream<DriverOrderStatusChange>

  /// Stream of dispatch-board events for this driver: a new targeted
  /// offer (`offer:new`), an offer that timed out (`offer:expired`), and
  /// the namespace-wide "someone claimed this open-pool order"
  /// (`delivery:claimed`). Opening the stream connects the socket if it
  /// isn't already up. The consumer reacts by fetching the authoritative
  /// pending list, dismissing a matching offer sheet, or dropping a
  /// claimed pin — see ``DriverShiftFeature``.
  public var dispatchEvents: @Sendable () async -> AsyncStream<DriverDispatchEvent>

  /// Tears the connection down and finishes every active event stream.
  /// Called on route teardown / delivery completion.
  public var disconnect: @Sendable () async -> Void

  public init(
    publishLocation: @Sendable @escaping (Coordinate) async -> Void,
    events: @Sendable @escaping () async -> AsyncStream<DriverOrderStatusChange>,
    disconnect: @Sendable @escaping () async -> Void,
    // Defaulted so existing call sites (and TestStore fixtures that only
    // exercise the status/location halves) compile unchanged: a client
    // that doesn't opt in simply never yields a dispatch event.
    dispatchEvents: @Sendable @escaping () async -> AsyncStream<DriverDispatchEvent> = {
      AsyncStream { $0.finish() }
    }
  ) {
    self.publishLocation = publishLocation
    self.events = events
    self.dispatchEvents = dispatchEvents
    self.disconnect = disconnect
  }
}

/// A dispatch-board event observed on the `/driver` socket. Kept as a
/// coarse enum (ids only) because the reducer does not trust the pushed
/// summary: `offerNew` triggers an authoritative pending-offers fetch,
/// `offerExpired` dismisses a matching sheet, and `deliveryClaimed`
/// removes a claimed pin.
public enum DriverDispatchEvent: Sendable, Equatable {
  case offerNew(offerId: UUID)
  case offerExpired(offerId: UUID)
  case deliveryClaimed(orderId: UUID)
  /// The server closed this driver's shift for them (currently only the
  /// workers' inactivity auto-expiry). The reducer tears the shift down to
  /// offline and surfaces a banner — a still-open app reconciles without
  /// waiting for the next `GET /v1/driver/me`.
  case shiftEnded(shiftId: UUID)
}

/// A status change observed on the `/driver` socket. The reducer maps
/// `status` onto its local delivery phase (advance-only) so a server
/// hop the driver didn't initiate — most importantly the vendor handoff
/// (`en_route_pickup → picked_up`) — reconciles the UI without polling.
public struct DriverOrderStatusChange: Sendable, Equatable {
  public let orderId: UUID
  public let status: OrderStatus
  public let occurredAt: Date

  public init(orderId: UUID, status: OrderStatus, occurredAt: Date) {
    self.orderId = orderId
    self.status = status
    self.occurredAt = occurredAt
  }
}

public extension DriverRealtimeClient {
  /// Production binding against the `/driver` namespace, JWT in
  /// `auth.token`, SocketIO reconnect (exponential backoff capped at
  /// 30s) enabled. The driver room is auto-joined server-side, so there
  /// is no client-side resubscribe to replay on reconnect.
  static func live(
    baseURL: URL,
    accessToken: @Sendable @escaping () async throws -> String
  ) -> DriverRealtimeClient {
    let connection = DriverRealtimeConnection(
      baseURL: baseURL,
      accessTokenProvider: accessToken
    )
    return DriverRealtimeClient(
      publishLocation: { coordinate in await connection.publishLocation(coordinate) },
      events: { await connection.events() },
      disconnect: { await connection.shutdown() },
      dispatchEvents: { await connection.dispatchEvents() }
    )
  }

  /// Test/preview fixture — publishing is a no-op and every event stream
  /// finishes immediately, so a TestStore that forgets to drive events
  /// simply observes nothing rather than hanging.
  static let unimplemented = DriverRealtimeClient(
    publishLocation: { _ in },
    events: { AsyncStream { $0.finish() } },
    disconnect: { },
    dispatchEvents: { AsyncStream { $0.finish() } }
  )
}

private enum DriverRealtimeClientKey: DependencyKey {
  static let liveValue: DriverRealtimeClient = .unimplemented
  static let testValue: DriverRealtimeClient = .unimplemented
}

public extension DependencyValues {
  var driverRealtimeClient: DriverRealtimeClient {
    get { self[DriverRealtimeClientKey.self] }
    set { self[DriverRealtimeClientKey.self] = newValue }
  }
}

// MARK: - SocketIO-backed connection

/// Actor owning the single `/driver` SocketIO connection: the location
/// publisher (throttled) and the status-change broadcaster. Library calls
/// go through ``SocketIOHandle``, which confines them to the library's
/// handle queue; the actor only holds the handle.
actor DriverRealtimeConnection {
  private let baseURL: URL
  private let accessTokenProvider: @Sendable () async throws -> String

  /// `nil` until the first publish / subscribe, and again after a
  /// teardown or a failed bootstrap, so the next call retries.
  private var handle: SocketIOHandle?
  /// Bumped by every bootstrap and teardown. Async work started for an
  /// older socket (token fetch, library callbacks) checks it and drops
  /// itself instead of acting on the current one.
  private var generation = 0
  private var isConnected = false
  private var backoff = RealtimeReconnectBackoff()
  private var pendingBootstrap: Task<Void, Never>?

  /// Open event subscribers keyed by an internal token. The reducer
  /// opens exactly one, but the map keeps the actor honest if a view
  /// re-subscribes before the prior stream finishes.
  private var eventContinuations: [UUID: AsyncStream<DriverOrderStatusChange>.Continuation] = [:]

  /// Open dispatch-board subscribers, keyed like ``eventContinuations``.
  /// Separate map so the shift home can observe offers/claims independently
  /// of any active-route status subscription.
  private var dispatchContinuations: [UUID: AsyncStream<DriverDispatchEvent>.Continuation] = [:]

  /// Client-side publish throttle. The server enforces ~1/sec too, but
  /// dropping here avoids burning the token bucket and the radio.
  private let minPublishInterval: Duration = .seconds(1)
  private let monotonicClock = ContinuousClock()
  private var lastPublishAt: ContinuousClock.Instant?

  /// One token-refresh reconnect per connect cycle (reset on a
  /// successful handshake) — same guard as ``RealtimeSocketConnection``
  /// so an expired *refresh* token can't loop the handshake forever.
  private var hasRetriedAuthThisCycle = false

  init(
    baseURL: URL,
    accessTokenProvider: @Sendable @escaping () async throws -> String
  ) {
    self.baseURL = baseURL
    self.accessTokenProvider = accessTokenProvider
  }

  func publishLocation(_ coordinate: Coordinate) {
    ensureConnected()
    guard isConnected, let handle else { return }
    let now = monotonicClock.now
    if let last = lastPublishAt, now - last < minPublishInterval { return }
    lastPublishAt = now
    // PostGIS / the server schema expect plain lat/lng doubles.
    handle.emitLocation(
      "driver:location:update",
      latitude: coordinate.latitude,
      longitude: coordinate.longitude
    )
  }

  func events() -> AsyncStream<DriverOrderStatusChange> {
    let (stream, continuation) = AsyncStream<DriverOrderStatusChange>.makeStream()
    let token = UUID()
    eventContinuations[token] = continuation
    continuation.onTermination = { [weak self] _ in
      guard let self else { return }
      Task { await self.removeEventContinuation(token: token) }
    }
    ensureConnected()
    return stream
  }

  func dispatchEvents() -> AsyncStream<DriverDispatchEvent> {
    let (stream, continuation) = AsyncStream<DriverDispatchEvent>.makeStream()
    let token = UUID()
    dispatchContinuations[token] = continuation
    continuation.onTermination = { [weak self] _ in
      guard let self else { return }
      Task { await self.removeDispatchContinuation(token: token) }
    }
    ensureConnected()
    return stream
  }

  func shutdown() {
    finishAllEvents()
    tearDownSocket()
    pendingBootstrap?.cancel()
    pendingBootstrap = nil
    backoff.reset()
    lastPublishAt = nil
  }

  // MARK: - Subscriber map

  private func removeEventContinuation(token: UUID) {
    eventContinuations.removeValue(forKey: token)
  }

  private func removeDispatchContinuation(token: UUID) {
    dispatchContinuations.removeValue(forKey: token)
  }

  private var hasSubscribers: Bool {
    !eventContinuations.isEmpty || !dispatchContinuations.isEmpty
  }

  // MARK: - SocketIO lifecycle

  /// Opens the socket unless one is open or a retry is already scheduled.
  /// After a failed bootstrap the next attempt waits out the backoff.
  private func ensureConnected() {
    guard handle == nil, pendingBootstrap == nil else { return }
    let delay = backoff.delay(from: Date())
    guard delay > 0 else {
      bootstrap()
      return
    }
    scheduleBootstrap(after: delay)
  }

  private func scheduleBootstrap(after delay: TimeInterval) {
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
    guard handle == nil else { return }
    bootstrap()
  }

  private func bootstrap() {
    generation += 1
    let current = generation
    let handle = SocketIOHandle(
      baseURL: baseURL,
      namespace: "/driver",
      queueLabel: "com.dankdash.realtime.driver"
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
        await self?.bootstrapFailed(generation: current)
      }
    }
  }

  /// No token, so this socket can never authenticate. It used to stay in
  /// `handle` forever, and since `ensureConnected` only bootstraps when no
  /// socket exists, the driver had no realtime for the rest of the shift.
  /// Drop it and, while anyone is still listening, schedule a fresh
  /// bootstrap after the backoff. Subscriber streams stay open across the
  /// retry; the reducers' polling covers the gap.
  private func bootstrapFailed(generation failed: Int) {
    guard failed == generation else { return }
    tearDownSocket()
    backoff.recordFailure(at: Date())
    if hasSubscribers, pendingBootstrap == nil {
      scheduleBootstrap(after: backoff.delay(from: Date()))
    }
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
    // The driver room is auto-joined server-side from the JWT `sub`, so
    // unlike a per-room subscription there is nothing to replay here.
  }

  private func handleDisconnected(generation disconnected: Int) {
    guard disconnected == generation else { return }
    isConnected = false
  }

  /// `clientEvent: .error` carries everything from handshake rejections
  /// to library-internal emit complaints. Auth rejections get one
  /// fresh-token reconnect; anything else is left to the manager's
  /// built-in reconnect, with the reducer's poll fallback covering the
  /// gap.
  private func handleSocketError(_ detail: String, generation errored: Int) {
    guard errored == generation else { return }
    // Emit-while-disconnected noise from a location publish racing a
    // reconnect — the reconnect machinery is already on it.
    if detail.contains("Tried emitting when not connected") { return }

    guard Self.isAuthRejection(detail) else { return }

    guard !hasRetriedAuthThisCycle else {
      // The retried handshake bounced too. Keeping this socket would
      // leave realtime (location publishing included) dead until sign-out:
      // the middleware will never accept it, and `ensureConnected` only
      // rebuilds when no socket exists. Handle it like a failed
      // bootstrap: drop the socket, back off, and rebuild with a fresh
      // token while anyone is listening. Subscriber streams stay open;
      // the reducers' polling covers the gap.
      hasRetriedAuthThisCycle = false
      bootstrapFailed(generation: generation)
      return
    }

    // Stale JWT (15-min TTL outlived by a long shift). Mint a fresh one
    // and reconnect — the new connect payload replaces the library's
    // stored one, so its own auto-reconnects carry the new token from
    // here on.
    hasRetriedAuthThisCycle = true
    let provider = accessTokenProvider
    let current = generation
    Task { [weak self] in
      do {
        let token = try await provider()
        await self?.connect(with: token, generation: current)
      } catch {
        await self?.bootstrapFailed(generation: current)
      }
    }
  }

  /// The `/driver` middleware rejects with exactly these codes
  /// (`apps/realtime/src/io/auth-middleware.ts`); all three are curable
  /// by handing the handshake a freshly-refreshed token.
  private static func isAuthRejection(_ detail: String) -> Bool {
    detail.contains("TOKEN_EXPIRED")
      || detail.contains("TOKEN_INVALID")
      || detail.contains("UNAUTHENTICATED")
  }

  private func finishAllEvents() {
    for (_, continuation) in eventContinuations {
      continuation.finish()
    }
    eventContinuations.removeAll()
    for (_, continuation) in dispatchContinuations {
      continuation.finish()
    }
    dispatchContinuations.removeAll()
  }

  private func broadcast(_ change: DriverOrderStatusChange, generation current: Int) {
    guard current == generation else { return }
    for (_, continuation) in eventContinuations {
      continuation.yield(change)
    }
  }

  private func broadcastDispatch(_ event: DriverDispatchEvent, generation current: Int) {
    guard current == generation else { return }
    for (_, continuation) in dispatchContinuations {
      continuation.yield(event)
    }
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
    // The driver room is auto-joined server-side on handshake; status
    // fan-out flows straight to this handler for any of the driver's
    // orders, no per-order subscribe to replay.
    socketHandle.on("order:status_changed") { [weak self] data in
      self?.handleStatusChanged(data: data, generation: current)
    }
    // Dispatch-board fan-out. `offer:new` / `offer:expired` land in this
    // driver's room; `delivery:claimed` is a namespace-wide broadcast to
    // every dasher (drop the claimed pin). All three carry ids only.
    socketHandle.on("offer:new") { [weak self] data in
      guard let offerId = Self.uuidField(data, "offerId") else { return }
      self?.dispatch(.offerNew(offerId: offerId), generation: current)
    }
    socketHandle.on("offer:expired") { [weak self] data in
      guard let offerId = Self.uuidField(data, "offerId") else { return }
      self?.dispatch(.offerExpired(offerId: offerId), generation: current)
    }
    socketHandle.on("delivery:claimed") { [weak self] data in
      guard let orderId = Self.uuidField(data, "orderId") else { return }
      self?.dispatch(.deliveryClaimed(orderId: orderId), generation: current)
    }
    // Shift lifecycle — the server auto-ended this driver's shift (inactivity).
    socketHandle.on("driver:shift_ended") { [weak self] data in
      guard let shiftId = Self.uuidField(data, "shiftId") else { return }
      self?.dispatch(.shiftEnded(shiftId: shiftId), generation: current)
    }
  }

  private nonisolated func handleStatusChanged(data: [Any], generation current: Int) {
    guard let dict = data.first as? [String: Any] else { return }
    guard let payload = try? JSONSerialization.data(withJSONObject: dict) else { return }
    // Reuse the customer-side parser: the `/driver` payload is the same
    // `{orderId, status, occurredAt}` shape with an extra `envelopeId`.
    guard let event = RealtimeEventParser.parse(name: "order:status_changed", payload: payload) else {
      return
    }
    guard case let .statusChanged(orderId, status, occurredAt) = event else { return }
    let change = DriverOrderStatusChange(orderId: orderId, status: status, occurredAt: occurredAt)
    Task { [weak self] in await self?.broadcast(change, generation: current) }
  }

  private nonisolated func dispatch(_ event: DriverDispatchEvent, generation current: Int) {
    Task { [weak self] in await self?.broadcastDispatch(event, generation: current) }
  }

  /// Pull a UUID out of the first payload dictionary, tolerating a
  /// malformed or absent value (returns nil → the handler drops the event
  /// rather than crashing the socket callback).
  private static func uuidField(_ data: [Any], _ key: String) -> UUID? {
    guard let dict = data.first as? [String: Any] else { return nil }
    return (dict[key] as? String).flatMap(UUID.init(uuidString:))
  }

  // MARK: - Test hooks

  var subscriberCount: Int { eventContinuations.count + dispatchContinuations.count }

  /// Whether a socket is held (open or connecting).
  var hasSocket: Bool { handle != nil }

  /// Feeds `detail` through the `clientEvent: .error` path of the current
  /// socket, as the library would.
  func simulateSocketError(_ detail: String) {
    handleSocketError(detail, generation: generation)
  }
}
