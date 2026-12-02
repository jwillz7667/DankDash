import Foundation
import os
import DankDashNetwork
import DankDashStorage

/// Production `AuthInterceptor`, shared by both app targets. Bearer-token
/// injection, the refresh path and the reducers' ``TokenStore`` all go
/// through this one actor, so there is exactly one session generation per
/// process (see ``AuthInterceptor``): a refresh that resolves after
/// sign-out can no longer write the old pair back to the keychain.
///
/// Both tokens are `.afterFirstUnlock` keychain items: a signed-in session
/// survives relaunches and refreshes silently, with no Face ID or password
/// prompt. The native apps never gate on biometry; payment authorization
/// happens on the web checkout, which has its own auth.
///
/// The refresh token is mirrored in ``SessionTokenCache`` so a hot session
/// skips the keychain round-trip. Only error *types* are logged on persist
/// failure, never token bytes.
public actor KeychainAuthInterceptor: AuthInterceptor {
  private let keychain: KeychainStore
  private let cache: SessionTokenCache
  private let log: Logger
  private var generation: UInt64 = 0

  public init(keychain: KeychainStore, cache: SessionTokenCache, logSubsystem: String) {
    self.keychain = keychain
    self.cache = cache
    self.log = Logger(subsystem: logSubsystem, category: "AuthInterceptor")
  }

  public func accessToken() async throws -> String {
    let stored: String?
    do {
      stored = try keychain.optionalString(forAccount: TokenStore.AccountKey.access)
    } catch {
      log.error("Access token read failed: \(String(describing: type(of: error)), privacy: .public)")
      throw APIError.unauthorized
    }
    guard let stored else { throw APIError.unauthorized }
    return stored
  }

  public func refreshToken() async -> String? {
    if let cached = await cache.currentRefreshToken() { return cached }
    let stored: String?
    do {
      stored = try keychain.optionalString(forAccount: TokenStore.AccountKey.refresh)
    } catch {
      log.error("Refresh token read failed: \(String(describing: type(of: error)), privacy: .public)")
      return nil
    }
    guard let stored else { return nil }
    await cache.setRefreshToken(stored)
    return stored
  }

  public func sessionGeneration() async -> UInt64 { generation }

  public func persist(tokens: TokenPairDTO) async {
    generation &+= 1
    await write(tokens)
  }

  public func persistRefreshed(tokens: TokenPairDTO, ifGeneration expected: UInt64) async -> Bool {
    guard generation == expected else { return false }
    await write(tokens)
    return true
  }

  public func clearTokens() async {
    generation &+= 1
    remove(account: TokenStore.AccountKey.access)
    remove(account: TokenStore.AccountKey.refresh)
    await cache.clear()
  }

  public func clearTokens(ifGeneration expected: UInt64) async -> Bool {
    guard generation == expected else { return false }
    await clearTokens()
    return true
  }

  /// Keychain presence probe for launch routing. Matches attributes only,
  /// never decrypts.
  public nonisolated func hasStoredSession() -> Bool {
    keychain.contains(account: TokenStore.AccountKey.access)
      && keychain.contains(account: TokenStore.AccountKey.refresh)
  }

  private func write(_ tokens: TokenPairDTO) async {
    do {
      try keychain.setString(
        tokens.accessToken,
        forAccount: TokenStore.AccountKey.access,
        protection: .afterFirstUnlock
      )
    } catch {
      log.error("Failed to persist access token: \(String(describing: type(of: error)), privacy: .public)")
    }
    do {
      try keychain.setString(
        tokens.refreshToken,
        forAccount: TokenStore.AccountKey.refresh,
        protection: .afterFirstUnlock
      )
    } catch {
      log.error("Failed to persist refresh token: \(String(describing: type(of: error)), privacy: .public)")
    }
    await cache.setRefreshToken(tokens.refreshToken)
  }

  private func remove(account: String) {
    do {
      try keychain.remove(account: account)
    } catch {
      log.error("Failed to remove keychain item: \(String(describing: type(of: error)), privacy: .public)")
    }
  }
}
