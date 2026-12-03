import Foundation

/// Why the API layer ended the local session on its own.
public enum SessionInvalidationReason: Sendable, Equatable {
  /// An authenticated call got a 401 the refresh path could not cure: the
  /// refresh token was rejected or missing, or the freshly refreshed
  /// access token was rejected too (the server revoked the session).
  case unauthorized
}

/// Fan-out of session invalidations from ``APIClient`` to whoever owns
/// app-level teardown (the root reducers). The API client clears the
/// tokens itself; subscribers route back to sign-in and stop every
/// session-scoped side effect (sockets, location, timers).
public actor SessionEventBroadcaster {
  private var continuations: [UUID: AsyncStream<SessionInvalidationReason>.Continuation] = [:]

  public init() {}

  /// A new subscription. Ending the iteration removes it.
  public func invalidations() -> AsyncStream<SessionInvalidationReason> {
    let (stream, continuation) = AsyncStream<SessionInvalidationReason>.makeStream(
      bufferingPolicy: .bufferingNewest(1)
    )
    let token = UUID()
    continuations[token] = continuation
    continuation.onTermination = { [weak self] _ in
      guard let self else { return }
      Task { await self.removeSubscriber(token) }
    }
    return stream
  }

  public func broadcast(_ reason: SessionInvalidationReason) {
    for continuation in continuations.values {
      continuation.yield(reason)
    }
  }

  /// Number of live subscribers. Test hook.
  public var subscriberCount: Int { continuations.count }

  private func removeSubscriber(_ token: UUID) {
    continuations.removeValue(forKey: token)
  }
}
