import Foundation

/// Abstracts the persistence + retrieval of the auth token pair so the
/// APIClient doesn't depend on Keychain directly (and tests can plug in
/// an in-memory implementation).
///
/// **Session generation.** Every conformer keeps a monotonic counter that
/// moves whenever a session starts (``persist(tokens:)``) or ends
/// (``clearTokens()``). The refresh path captures the generation before it
/// goes to the network and writes the rotated pair back through
/// ``persistRefreshed(tokens:ifGeneration:)``, which refuses the write if
/// the session was cleared or replaced while the refresh was in flight.
/// Without that guard a refresh that resolves just after sign-out puts the
/// old user's tokens back in the keychain, and the next launch silently
/// signs them in again.
///
/// Mark conformers `Sendable`; the APIClient holds the interceptor
/// across actor boundaries.
public protocol AuthInterceptor: Sendable {
  /// Current access token. Throws `APIError.unauthorized` when none is
  /// available — usually means the session was cleared and the call
  /// shouldn't have been attempted.
  func accessToken() async throws -> String
  /// Current refresh token, if any. `nil` triggers `APIError.noRefreshToken`.
  func refreshToken() async -> String?
  /// Current session generation. Bumped by ``persist(tokens:)`` and by
  /// every clear that actually runs.
  func sessionGeneration() async -> UInt64
  /// Persists a token pair that starts a new session (login, register,
  /// MFA completion). Bumps the session generation.
  func persist(tokens: TokenPairDTO) async
  /// Persists a pair rotated by the refresh endpoint, but only while the
  /// session generation still equals `generation`. Returns `false` and
  /// writes nothing when the session ended or was replaced meanwhile.
  func persistRefreshed(tokens: TokenPairDTO, ifGeneration generation: UInt64) async -> Bool
  /// Clears every stored credential and bumps the session generation.
  func clearTokens() async
  /// Clears every stored credential only while the session generation
  /// still equals `generation`. Returns whether it cleared. Used by the
  /// terminal-401 path and by sign-out so a stale failure can never wipe
  /// the tokens of a session that started after it.
  func clearTokens(ifGeneration generation: UInt64) async -> Bool
}

/// In-memory implementation used by tests and as a sane default in
/// previews. Production wires Keychain through `KeychainAuthInterceptor`
/// in DankDashFeatures.
public actor InMemoryAuthInterceptor: AuthInterceptor {
  private var access: String?
  private var refresh: String?
  private var generation: UInt64 = 0

  public init(access: String? = nil, refresh: String? = nil) {
    self.access = access
    self.refresh = refresh
  }

  public func accessToken() async throws -> String {
    guard let access else { throw APIError.unauthorized }
    return access
  }

  public func refreshToken() async -> String? { refresh }

  public func sessionGeneration() async -> UInt64 { generation }

  public func persist(tokens: TokenPairDTO) async {
    generation &+= 1
    access = tokens.accessToken
    refresh = tokens.refreshToken
  }

  public func persistRefreshed(tokens: TokenPairDTO, ifGeneration expected: UInt64) async -> Bool {
    guard generation == expected else { return false }
    access = tokens.accessToken
    refresh = tokens.refreshToken
    return true
  }

  public func clearTokens() async {
    generation &+= 1
    access = nil
    refresh = nil
  }

  public func clearTokens(ifGeneration expected: UInt64) async -> Bool {
    guard generation == expected else { return false }
    await clearTokens()
    return true
  }
}
