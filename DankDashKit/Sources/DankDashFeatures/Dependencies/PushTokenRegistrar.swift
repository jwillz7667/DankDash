import Foundation
import os
#if canImport(UIKit)
import UIKit
#endif
import DankDashNetwork

/// Owns the APNs device token for one app and keeps the server's
/// `push_tokens` row in step with who is signed in:
///
///   - every APNs token update is posted to `POST /v1/me/push-tokens`
///     (dropped quietly when nobody is signed in);
///   - ``registerCurrentToken()`` re-posts the latest token after every
///     sign-in, so a user who signs in after launch gets pushes without a
///     relaunch;
///   - ``unregister()`` retires the stored registration with
///     `DELETE /v1/me/push-tokens/:id` on sign-out, so the previous user's
///     order pushes stop landing on a shared device.
///
/// The server returns the row id on register; it is kept in
/// `UserDefaults` (not secret: it only names a row the server scopes to
/// its owner) so a sign-out after a relaunch can still retire it.
///
/// Both app delegates forward the three APNs callbacks here; the
/// composition root hands the same instance to ``SessionClient``.
@MainActor
public final class PushTokenRegistrar {
  private let deviceIdKey: String
  private let appVariant: PushAppVariant
  private let apiClient: APIClient
  private let pushClient: PushNotificationClient
  private let defaults: UserDefaults
  private let log = Logger(subsystem: "com.dankdash", category: "PushTokenRegistrar")
  private var forwardingTask: Task<Void, Never>?
  private var latestTokenHex: String?

  public init(
    deviceIdKey: String,
    appVariant: PushAppVariant,
    apiClient: APIClient,
    pushClient: PushNotificationClient = .live,
    defaults: UserDefaults = .standard
  ) {
    self.deviceIdKey = deviceIdKey
    self.appVariant = appVariant
    self.apiClient = apiClient
    self.pushClient = pushClient
    self.defaults = defaults
  }

  /// UserDefaults key holding the server id of this device's current
  /// registration.
  var registeredTokenIdKey: String { "\(deviceIdKey).registeredPushTokenId" }

  /// Server id of the current registration, if any.
  public var registeredTokenId: String? {
    defaults.string(forKey: registeredTokenIdKey)
  }

  /// Requests authorization, registers with APNs, and starts draining
  /// device-token updates into the server. Idempotent — repeat calls
  /// don't start a second forwarding loop.
  public func bootstrap() {
    if forwardingTask == nil {
      forwardingTask = Task { [weak self] in
        await self?.forwardTokens()
      }
    }
    Task { [pushClient] in
      let granted = await pushClient.requestAuthorization()
      guard granted else { return }
      await pushClient.registerForRemoteNotifications()
    }
  }

  public func didRegister(_ token: Data) {
    pushClient.submitDeviceToken(token)
  }

  public func didFailToRegister(_ error: Error) {
    pushClient.submitRegistrationFailure(error)
  }

  /// Posts the latest APNs token for the signed-in user and remembers the
  /// returned row id. No-op until APNs has delivered a token; the
  /// forwarding loop registers it when it arrives.
  public func registerCurrentToken() async {
    guard let hex = latestTokenHex else { return }
    let body = RegisterDeviceRequestDTO(
      apnsToken: hex,
      deviceId: resolvedDeviceId(),
      appVariant: appVariant
    )
    do {
      let response = try await apiClient.send(NotificationsEndpoints.registerDevice(body: body))
      defaults.set(response.pushToken.id, forKey: registeredTokenIdKey)
    } catch APIError.unauthorized {
      // Nobody is signed in yet. The post-sign-in call registers it.
      log.debug("Push token registration deferred until sign-in")
    } catch {
      log.error("Push token registration failed: \(String(describing: error), privacy: .public)")
    }
  }

  /// Retires this device's registration on the server and forgets the
  /// stored id. The id is dropped even if the DELETE fails: the next
  /// sign-in on this device re-registers the APNs token, and the server
  /// deactivates any other user's row carrying the same token.
  public func unregister() async {
    guard let id = registeredTokenId else { return }
    defaults.removeObject(forKey: registeredTokenIdKey)
    do {
      _ = try await apiClient.send(NotificationsEndpoints.deregisterDevice(id: id))
    } catch {
      log.error("Push token deregistration failed: \(String(describing: error), privacy: .public)")
    }
  }

  /// Forgets the stored registration id without calling the server. Used
  /// when the session is already dead server-side (account deletion,
  /// terminal 401).
  public func forget() {
    defaults.removeObject(forKey: registeredTokenIdKey)
  }

  /// Handles one APNs token: remember it, then register it for whoever is
  /// signed in.
  func receivedDeviceToken(_ data: Data) async {
    latestTokenHex = data.map { String(format: "%02x", $0) }.joined()
    await registerCurrentToken()
  }

  private func forwardTokens() async {
    for await update in pushClient.tokenUpdates() {
      switch update {
      case .registered(let data):
        await receivedDeviceToken(data)
      case .failed(let reason):
        log.error("APNs registration failed: \(reason, privacy: .public)")
      }
    }
  }

  private func resolvedDeviceId() -> UUID {
    #if canImport(UIKit)
    if let vendorId = UIDevice.current.identifierForVendor {
      return vendorId
    }
    #endif
    if let raw = defaults.string(forKey: deviceIdKey), let uuid = UUID(uuidString: raw) {
      return uuid
    }
    let generated = UUID()
    defaults.set(generated.uuidString, forKey: deviceIdKey)
    return generated
  }
}
