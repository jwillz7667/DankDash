import Foundation

/// Notifications endpoint catalog. Registers and retires the APNs device
/// token for the calling user so the backend's notification dispatcher
/// fans order / dispatch pushes to the right device + app variant only
/// while that user is signed in on it.
public enum NotificationsEndpoints {
  /// `POST /v1/me/push-tokens`. `PushTokenRegistrar` fires this on every
  /// APNs token callback and again after every sign-in. The server upserts
  /// the row keyed by `(user_id, device_id, app_variant)`, deactivates any
  /// other user's active row with the same APNs token, and returns the row
  /// (`{ pushToken: { id, ... } }`). The client keeps the `id` so sign-out
  /// can retire exactly this registration.
  public static func registerDevice(
    body: RegisterDeviceRequestDTO
  ) -> Endpoint<RegisterPushTokenResponseDTO> {
    Endpoint(
      method: .POST,
      path: "v1/me/push-tokens",
      body: AnyEncodableBody(body),
      requiresAuth: true
    )
  }

  /// `DELETE /v1/me/push-tokens/:id`. Deactivates the registration so the
  /// signed-out user's pushes stop landing on this device. Called on
  /// sign-out, before `POST /v1/auth/logout`.
  public static func deregisterDevice(id: String) -> Endpoint<EmptyResponse> {
    Endpoint(
      method: .DELETE,
      path: "v1/me/push-tokens/\(id.lowercased())",
      requiresAuth: true
    )
  }
}
