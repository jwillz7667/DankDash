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
///   - ``didInvalidate`` is what the root runs after such an invalidation.
///     With no session left the push row can't be retired
///     (`DELETE /v1/me/push-tokens/:id` needs auth), so it only forgets
///     the stored registration id. The server row stays active until the
///     next sign-in on this device re-registers the same APNs token, which
///     deactivates every other user's row carrying it (remediation
///     contracts, Push tokens). Until then the signed-out user's pushes
///     can still reach this device; that is the strictest behavior
///     available without a session.
public struct SessionClient: Sendable {
  public var didSignIn: @Sendable () async -> Void
  public var signOut: @Sendable () async -> Void
  public var discardLocalSession: @Sendable () async -> Void
  public var invalidations: @Sendable () async -> AsyncStream<SessionInvalidationReason>
  public var didInvalidate: @Sendable () async -> Void

  public init(
    didSignIn: @Sendable @escaping () async -> Void,
    signOut: @Sendable @escaping () async -> Void,
    discardLocalSession: @Sendable @escaping () async -> Void,
    invalidations: @Sendable @escaping () async -> AsyncStream<SessionInvalidationReason>,
    didInvalidate: @Sendable @escaping () async -> Void = {}
  ) {
    self.didSignIn = didSignIn
    self.signOut = signOut
    self.discardLocalSession = discardLocalSession
    self.invalidations = invalidations
    self.didInvalidate = didInvalidate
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
      invalidations: { await events.invalidations() },
      didInvalidate: { await forgetPushToken() }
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
