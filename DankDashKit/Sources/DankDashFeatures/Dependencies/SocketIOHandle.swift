import Foundation
@preconcurrency import SocketIO

/// One `SocketManager` + namespace socket, with every library call
/// confined to the manager's handle queue.
///
/// socket.io-client-swift is not thread-safe: the manager, its engine and
/// its sockets must only be touched on `handleQueue`, which defaults to
/// the main queue. The realtime actors used to call `connect` / `emit` /
/// `disconnect` from their own executor, racing the library's callbacks.
/// This wrapper owns a private serial queue, passes it as `.handleQueue`,
/// and hops onto it for every call; event callbacks arrive on the same
/// queue and are forwarded as plain `[Any]` payloads.
///
/// `@unchecked Sendable`: the only mutable state is the library's, and it
/// is touched exclusively on `queue`.
final class SocketIOHandle: @unchecked Sendable {
  /// Library lifecycle events the realtime actors observe.
  enum LifecycleEvent: Sendable {
    case connect
    case disconnect
    case error
  }

  private let queue: DispatchQueue
  private let manager: SocketManager
  private let socket: SocketIOClient

  init(baseURL: URL, namespace: String, queueLabel: String) {
    let queue = DispatchQueue(label: queueLabel)
    // No `.connectParams` token — the server reads only
    // `handshake.auth.token`, which `connect(token:)` supplies.
    let config: SocketIOClientConfiguration = [
      .compress,
      .reconnects(true),
      .reconnectWait(1),
      .reconnectWaitMax(30),
      .forceWebsockets(true),
      .handleQueue(queue),
    ]
    let manager = SocketManager(socketURL: baseURL, config: config)
    self.queue = queue
    self.manager = manager
    // Creating the namespace socket before any connection exists touches
    // no shared engine state; everything after this runs on `queue`.
    self.socket = manager.socket(forNamespace: namespace)
  }

  func on(_ event: LifecycleEvent, handler: @escaping @Sendable ([Any]) -> Void) {
    queue.async {
      let clientEvent: SocketClientEvent
      switch event {
      case .connect: clientEvent = .connect
      case .disconnect: clientEvent = .disconnect
      case .error: clientEvent = .error
      }
      self.socket.on(clientEvent: clientEvent) { data, _ in handler(data) }
    }
  }

  func on(_ event: String, handler: @escaping @Sendable ([Any]) -> Void) {
    queue.async {
      self.socket.on(event) { data, _ in handler(data) }
    }
  }

  /// Connects (or reconnects) with `token` in `handshake.auth.token`. The
  /// library stores the payload, so its own auto-reconnects reuse it until
  /// the next call replaces it.
  func connect(token: String) {
    queue.async {
      self.socket.connect(withPayload: ["token": token])
    }
  }

  /// Emits a `{lat, lng}` payload (the only client-to-server emit the apps
  /// make).
  func emitLocation(_ event: String, latitude: Double, longitude: Double) {
    queue.async {
      self.socket.emit(event, ["lat": latitude, "lng": longitude] as [String: Any])
    }
  }

  /// Drops every handler first, so a late library callback can't reach an
  /// actor that has already moved on, then closes the connection.
  func disconnect() {
    queue.async {
      self.socket.removeAllHandlers()
      self.socket.disconnect()
      self.manager.disconnect()
    }
  }
}

/// Retry schedule for a realtime bootstrap that failed before the socket
/// could connect (no access token, refresh failed). Exponential from 1s,
/// capped at 30s like the library's own reconnect, reset by a successful
/// handshake or a teardown.
struct RealtimeReconnectBackoff: Equatable, Sendable {
  static let baseDelay: TimeInterval = 1
  static let maxDelay: TimeInterval = 30

  private(set) var failures = 0
  private(set) var nextAttemptAt: Date?

  mutating func recordFailure(at now: Date) {
    failures += 1
    let exponent = Double(min(failures - 1, 10))
    let delay = min(Self.maxDelay, Self.baseDelay * pow(2, exponent))
    nextAttemptAt = now.addingTimeInterval(delay)
  }

  /// Seconds to wait before the next bootstrap may run; 0 when it may run
  /// now.
  func delay(from now: Date) -> TimeInterval {
    guard let nextAttemptAt else { return 0 }
    return max(0, nextAttemptAt.timeIntervalSince(now))
  }

  mutating func reset() {
    failures = 0
    nextAttemptAt = nil
  }
}
