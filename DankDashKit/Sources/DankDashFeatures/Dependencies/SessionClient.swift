import Foundation
import os
import ComposableArchitecture
import DankDashNetwork

private let sessionLog = Logger(subsystem: "com.dankdash", category: "Session")

/// Session lifecycle owned by the root reducers: what happens around a
/// sign-in, a sign-out, and a session the API layer ended on its own.
///
///   - ``didSignIn`` runs after every successful login / registration and
///     registers this device's APNs token for the new user.
///   - ``signOut`` is the voluntary path. It retires the push registration
///     (`DELETE /v1/me/push-tokens/:id`), revokes the server session
///     (`POST /v1/auth/logout {refreshToken}`), both best-effort, and then
///     clears the local tokens. The clear is conditional on the session
///     generation read at the start, so it can never wipe a session that
///     started while the server calls were in flight.
///   - ``discardLocalSession`` is for a session that is already dead
///     server-side (account deletion): no server calls, local clear only.
///   - ``invalidations`` yields whenever the API layer ended the session
///     (terminal 401). The tokens are already gone by then; subscribers
///     route to sign-in and stop every session-scoped side effect.
public struct SessionClient: Sendable {
  public var didSignIn: @Sendable () async -> Void
  public var signOut: @Sendable () async -> Void
  public var discardLocalSession: @Sendable () async -> Void
  public var invalidations: @Sendable () async -> AsyncStream<SessionInvalidationReason>

  public init(
    didSignIn: @Sendable @escaping () async -> Void,
    signOut: @Sendable @escaping () async -> Void,
    discardLocalSession: @Sendable @escaping () async -> Void,
    invalidations: @Sendable @escaping () async -> AsyncStream<SessionInvalidationReason>
  ) {
    self.didSignIn = didSignIn
    self.signOut = signOut
    self.discardLocalSession = discardLocalSession
    self.invalidations = invalidations
  }
}

public extension SessionClient {
  /// Production binding. `registerPushToken` / `unregisterPushToken` /
  /// `forgetPushToken` are the app's ``PushTokenRegistrar`` hooks.
  static func live(
    apiClient: APIClient,
    events: SessionEventBroadcaster,
    registerPushToken: @Sendable @escaping () async -> Void,
    unregisterPushToken: @Sendable @escaping () async -> Void,
    forgetPushToken: @Sendable @escaping () async -> Void
  ) -> SessionClient {
    SessionClient(
      didSignIn: { await registerPushToken() },
      signOut: {
        let generation = await apiClient.sessionGeneration()
        // Retire the push registration first: it needs a live session.
        await unregisterPushToken()
        if let refreshToken = await apiClient.currentRefreshToken() {
          do {
            _ = try await apiClient.send(
              AuthEndpoints.logout(LogoutRequestDTO(refreshToken: refreshToken))
            )
          } catch {
            // Best-effort: the local session ends regardless, and the
            // server's refresh family expires on its own.
            sessionLog.error("Server logout failed: \(String(describing: error), privacy: .public)")
          }
        }
        await apiClient.endSession(ifGeneration: generation)
      },
      discardLocalSession: {
        let generation = await apiClient.sessionGeneration()
        await forgetPushToken()
        await apiClient.endSession(ifGeneration: generation)
      },
      invalidations: { await events.invalidations() }
    )
  }

  /// Test / preview fixture: every lifecycle hook is a no-op and the
  /// invalidation stream finishes immediately, so a root reducer's
  /// subscription effect completes on its own.
  static let noop = SessionClient(
    didSignIn: {},
    signOut: {},
    discardLocalSession: {},
    invalidations: { AsyncStream { $0.finish() } }
  )
}

private enum SessionClientKey: DependencyKey {
  static let liveValue: SessionClient = .noop
  static let testValue: SessionClient = .noop
}

public extension DependencyValues {
  var sessionClient: SessionClient {
    get { self[SessionClientKey.self] }
    set { self[SessionClientKey.self] = newValue }
  }
}
