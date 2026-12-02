import SwiftUI
import UIKit
import UserNotifications
import ComposableArchitecture
import DankDashFeatures
import DankDashNetwork

@main
struct DankDasherApp: App {
  @UIApplicationDelegateAdaptor(DankDasherAppDelegate.self) private var appDelegate

  @MainActor
  static let store = Store(initialState: DriverRootFeature.State()) {
    DriverRootFeature()
  } withDependencies: { dependencies in
    AppEnvironment.live.prepareDependencies(&dependencies)
  }

  var body: some Scene {
    WindowGroup {
      RootView(store: Self.store)
        .preferredColorScheme(.light)
        .dynamicTypeSize(.medium ... .accessibility1)
        .onOpenURL { url in
          Self.store.send(.deepLinkReceived(url))
        }
    }
  }
}

final class DankDasherAppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
  /// Same instance the session client uses, so sign-in re-registers and
  /// sign-out retires the token this delegate received from APNs.
  private let registrar = AppEnvironment.live.pushRegistrar

  func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    // Own foreground presentation and tap routing for dispatch-offer
    // pushes; without a delegate a tapped offer push only opened the app.
    UNUserNotificationCenter.current().delegate = self
    registrar.bootstrap()
    return true
  }

  func application(
    _ application: UIApplication,
    didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data
  ) {
    registrar.didRegister(deviceToken)
  }

  func application(
    _ application: UIApplication,
    didFailToRegisterForRemoteNotificationsWithError error: Error
  ) {
    registrar.didFailToRegister(error)
  }

  // MARK: - UNUserNotificationCenterDelegate

  /// Show offer pushes while the app is foregrounded: an offer has a short
  /// acceptance window, so a silent drop costs the driver the delivery.
  func userNotificationCenter(
    _ center: UNUserNotificationCenter,
    willPresent notification: UNNotification,
    withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
  ) {
    completionHandler([.banner, .list, .sound])
  }

  /// Route a tapped push through the same deep-link path as a URL open
  /// (`dankdasher://offer/<orderId>` lands on the offer's accept step).
  func userNotificationCenter(
    _ center: UNUserNotificationCenter,
    didReceive response: UNNotificationResponse,
    withCompletionHandler completionHandler: @escaping () -> Void
  ) {
    defer { completionHandler() }
    let userInfo = response.notification.request.content.userInfo
    guard let url = DriverPushRouter.deepLink(from: userInfo) else { return }
    DankDasherApp.store.send(.deepLinkReceived(url))
  }
}
