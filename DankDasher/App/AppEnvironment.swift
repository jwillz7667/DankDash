import Foundation
import ComposableArchitecture
import DankDashNetwork
import DankDashStorage
import DankDashFeatures

/// Composition root for the DankDasher driver app. Mirrors the
/// consumer's `AppEnvironment` shape — one shared `APIClient` with the
/// shared `KeychainAuthInterceptor` and a per-target Keychain service
/// name — and adds the driver-specific live bindings (location,
/// battery, shift, heatmap, onboarding, document picker, session/draft
/// stores). The reducers consume these via `@Dependency` so the
/// composition is the only place that knows the live wiring.
///
/// Hosts come from ``AppConfiguration`` (`DankDasher/Config/*.xcconfig`,
/// which include the consumer app's files so both apps share one set of
/// hosts, CDN included).
///
/// Keychain service is `com.dankdash.driver.auth` so a consumer app
/// session on the same device doesn't collide with a driver session.
/// The two binaries can both be installed during dogfooding without
/// either flushing the other's tokens.
struct AppEnvironment {
  let configuration: AppConfiguration
  let keychain: KeychainStore
  /// Process-lifetime in-memory home of the refresh token, shared by the
  /// interceptor and `TokenStore.live` so a hot session skips the keychain
  /// round-trip on refresh.
  let sessionTokenCache: SessionTokenCache
  /// The one auth interceptor for the process: the APIClient, the
  /// reducers' `TokenStore` and sign-out all share its session generation.
  let interceptor: KeychainAuthInterceptor
  /// Terminal-401 fan-out from the APIClient to the root reducer.
  let sessionEvents: SessionEventBroadcaster
  /// Shared APIClient. Built once during `.live` initialization so the
  /// reducer dependency graph and the ``DankDasherAppDelegate``
  /// APNs-registration path share the same instance — same baseURL,
  /// same auth interceptor, same in-flight refresh-token coordination.
  let apiClient: APIClient
  /// APNs token owner. The app delegate forwards the APNs callbacks here;
  /// the session client re-registers after sign-in and retires the
  /// registration on sign-out, so offer pushes follow the signed-in driver.
  let pushRegistrar: PushTokenRegistrar

  static let live: AppEnvironment = {
    let configuration = loadConfiguration()
    let keychain = KeychainStore(service: "com.dankdash.driver.auth")
    let sessionTokenCache = SessionTokenCache()
    let interceptor = KeychainAuthInterceptor(
      keychain: keychain,
      cache: sessionTokenCache,
      logSubsystem: "Res.DankDasher"
    )
    let sessionEvents = SessionEventBroadcaster()
    let apiClient = APIClient(
      baseURL: configuration.apiBaseURL,
      session: URLSession(configuration: .ephemeral),
      interceptor: interceptor,
      sessionEvents: sessionEvents
    )
    let pushRegistrar = PushTokenRegistrar(
      deviceIdKey: "com.dankdash.driver.deviceId.fallback",
      appVariant: .driver,
      apiClient: apiClient
    )
    return AppEnvironment(
      configuration: configuration,
      keychain: keychain,
      sessionTokenCache: sessionTokenCache,
      interceptor: interceptor,
      sessionEvents: sessionEvents,
      apiClient: apiClient,
      pushRegistrar: pushRegistrar
    )
  }()

  func prepareDependencies(_ dependencies: inout DependencyValues) {
    // Shared auth stack (same JWT public key, same refresh endpoint as
    // the consumer app — RS256 ES256 keys live on the server).
    dependencies.authAPIClient = .live(apiClient: apiClient)
    dependencies.tokenStore = .live(interceptor: interceptor)
    dependencies.sessionClient = .live(
      apiClient: apiClient,
      events: sessionEvents,
      registerPushToken: { [pushRegistrar] in await pushRegistrar.registerCurrentToken() },
      unregisterPushToken: { [pushRegistrar] in await pushRegistrar.unregister() },
      forgetPushToken: { [pushRegistrar] in await pushRegistrar.forget() }
    )
    dependencies.cdnBaseURL = configuration.cdnBaseURL

    // Driver-specific read/write surface (Phase 8 + Phase 20 endpoints).
    dependencies.driverAppAPIClient = .live(apiClient: apiClient)
    dependencies.driverShiftAPIClient = .live(apiClient: apiClient)
    dependencies.driverHeatmapAPIClient = .live(apiClient: apiClient)
    dependencies.driverOnboardingAPIClient = .live(apiClient: apiClient)
    // Presigned upload of onboarding documents to the private bucket; the
    // PUT goes through its own session so no bearer token reaches storage.
    dependencies.driverDocumentUploadClient = .live(apiClient: apiClient)
    dependencies.dispatchOfferAPIClient = .live(apiClient: apiClient)
    dependencies.offerSubscriptionClient = .live(apiClient: apiClient)
    dependencies.deliveriesAPIClient = .live(apiClient: apiClient)
    dependencies.driverOrdersAPIClient = .live(apiClient: apiClient)
    dependencies.driverIDScanAPIClient = .live(apiClient: apiClient)
    dependencies.driverCashoutAPIClient = .live(apiClient: apiClient)
    // Aeropay redirects to a checkout-web page when the hosted bank-link
    // flow finishes (the old dasher.dankdash.com path was served by
    // nothing); the `bank_account.linked` webhook is the source of truth.
    dependencies.driverPayoutAccountAPIClient = .live(
      apiClient: apiClient,
      returnURL: configuration.paymentLinkReturnURL,
      hostedURLPolicy: configuration.aeropayURLPolicy
    )
    dependencies.hapticsClient = .live

    // Veriff iOS SDK binding for the mandatory handoff ID scan. The
    // DankDashKit package ships a placeholder `.live` (the SDK is an
    // iOS-only binary that can't link on the macOS test host); the app
    // target owns the real launch closure. See
    // `VeriffIdentityVerificationClient.swift`.
    dependencies.identityVerificationClient = .veriff

    // Local persistence — driver session lives in a per-target
    // UserDefaults suite; document drafts + application draft live in
    // the per-target Application Support directory.
    dependencies.driverSessionStoreClient = .live()
    dependencies.driverApplicationDraftStoreClient = .live()
    dependencies.documentDraftStoreClient = .live()

    // Hardware coordinators — `CLLocationManager` (with the `location`
    // background mode entitlement) + `UIDevice.batteryLevel`.
    dependencies.backgroundLocationClient = .live
    dependencies.batteryMonitorClient = .live

    // Map helpers — bounding-region math + the Apple Maps hand-off the
    // active-route "Open in Maps" button shells out to.
    dependencies.mapClient = .live

    // Delivery-scoped realtime: publishes the driver's live location to
    // the `/driver` Socket.io namespace (the consumer's tracking map
    // consumes it) and observes `order:status_changed` so the vendor
    // handoff reconciles the active-route UI without polling.
    // `validAccessToken()` (not a raw Keychain read): the Socket.io
    // handshake replays whatever token it was handed, with no 401-retry
    // layer, so a JWT past its 15-min TTL must be refreshed *before*
    // the handshake — a mid-shift route open would otherwise bounce off
    // the `/driver` middleware with TOKEN_EXPIRED.
    dependencies.driverRealtimeClient = .live(
      baseURL: configuration.realtimeBaseURL,
      accessToken: { [apiClient] in try await apiClient.validAccessToken() }
    )

    // I/O surfaces — file picker for onboarding documents,
    // notifications for offer pushes (Phase 20 wires the offer-receipt
    // side; the registration path itself lives in the app delegate).
    dependencies.documentPickerClient = .system
    dependencies.pushNotificationClient = .live
  }

  /// A missing or malformed host is a build defect (the xcconfig is not
  /// attached, or a value is wrong). Stop at launch instead of guessing a
  /// host: a guess is how Debug builds ended up talking to production.
  private static func loadConfiguration() -> AppConfiguration {
    do {
      return try AppConfiguration.load(from: Bundle.main.infoDictionary ?? [:])
    } catch {
      fatalError("DankDasher build configuration is invalid: \(error)")
    }
  }
}
