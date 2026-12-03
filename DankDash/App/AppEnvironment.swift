import Foundation
import ComposableArchitecture
import DankDashNetwork
import DankDashStorage
import DankDashFeatures

/// Composition root for the consumer iOS app. Owns the singleton
/// APIClient + KeychainStore wiring and exposes a `prepareDependencies`
/// helper so the @main entrypoint can register the live closure-backed
/// dependencies the reducers consume via `@Dependency`.
///
/// Hosts come from ``AppConfiguration``: `DankDash/Config/Debug.xcconfig`
/// (local stack) or `Release.xcconfig` (production), surfaced through
/// `$(VAR)` entries in `Info.plist`. Nothing is compiled in.
///
/// Apple §10.4 constraint: this app is menu-only. Checkout opens a Safari
/// view on the checkout web host, and only that host (see
/// ``AppConfiguration/checkoutURLPolicy``).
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
  /// Shared APIClient. Created once during ``live`` initialization so the
  /// reducer dependency graph and the ``AppDelegate`` APNs-registration
  /// path use the same instance — same baseURL, same auth interceptor,
  /// same in-flight refresh-token coordination.
  let apiClient: APIClient
  /// APNs token owner. The app delegate forwards the APNs callbacks here;
  /// the session client re-registers after sign-in and retires the
  /// registration on sign-out.
  let pushRegistrar: PushTokenRegistrar

  static let live: AppEnvironment = {
    let configuration = loadConfiguration()
    let keychain = KeychainStore(service: "com.dankdash.consumer.auth")
    let sessionTokenCache = SessionTokenCache()
    let interceptor = KeychainAuthInterceptor(
      keychain: keychain,
      cache: sessionTokenCache,
      logSubsystem: "Res.DankDash"
    )
    let sessionEvents = SessionEventBroadcaster()
    let apiClient = APIClient(
      baseURL: configuration.apiBaseURL,
      session: URLSession(configuration: .ephemeral),
      interceptor: interceptor,
      sessionEvents: sessionEvents
    )
    let pushRegistrar = PushTokenRegistrar(
      deviceIdKey: "com.dankdash.consumer.deviceId.fallback",
      appVariant: .consumer,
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

  /// A missing or malformed host is a build defect (the xcconfig is not
  /// attached, or a value is wrong). Stop at launch instead of guessing a
  /// host: a guess is how Debug builds ended up talking to production.
  private static func loadConfiguration() -> AppConfiguration {
    do {
      return try AppConfiguration.load(from: Bundle.main.infoDictionary ?? [:])
    } catch {
      fatalError("DankDash build configuration is invalid: \(error)")
    }
  }

  func prepareDependencies(_ dependencies: inout DependencyValues) {
    dependencies.authAPIClient = .live(apiClient: apiClient)
    dependencies.tokenStore = .live(interceptor: interceptor)
    dependencies.sessionClient = .live(
      apiClient: apiClient,
      events: sessionEvents,
      registerPushToken: { [pushRegistrar] in await pushRegistrar.registerCurrentToken() },
      unregisterPushToken: { [pushRegistrar] in await pushRegistrar.unregister() },
      forgetPushToken: { [pushRegistrar] in await pushRegistrar.forget() }
    )
    dependencies.catalogAPIClient = .live(apiClient: apiClient)
    dependencies.catalogCacheClient = .live()
    dependencies.locationClient = .live
    dependencies.documentDownloadClient = .live
    dependencies.cdnBaseURL = configuration.cdnBaseURL

    // Phase-18 additions: cart + orders + addresses + handoff +
    // realtime + storage + URL opener + map + push. Every reducer
    // pulls these via `@Dependency`, so they need a live binding
    // before the root store is constructed.
    dependencies.cartAPIClient = .live(apiClient: apiClient)
    dependencies.checkoutAPIClient = .live(apiClient: apiClient)
    dependencies.ordersAPIClient = .live(apiClient: apiClient)
    dependencies.meAPIClient = .live(apiClient: apiClient)
    dependencies.addressAPIClient = .live(apiClient: apiClient)
    dependencies.favoritesAPIClient = .live(apiClient: apiClient)
    // Aeropay redirects to a checkout-web page when the hosted bank-link
    // flow finishes; the `bank_account.linked` webhook is the source of
    // truth, the page only has to exist.
    dependencies.paymentMethodAPIClient = .live(
      apiClient: apiClient,
      returnURL: configuration.paymentLinkReturnURL,
      hostedURLPolicy: configuration.aeropayURLPolicy
    )
    dependencies.notificationPreferencesAPIClient = .live(apiClient: apiClient)
    dependencies.handoffAPIClient = .live(
      apiClient: apiClient,
      exchangeURLPolicy: configuration.checkoutURLPolicy
    )
    dependencies.kycAPIClient = .live(
      apiClient: apiClient,
      inquiryURLPolicy: configuration.personaURLPolicy
    )
    // `validAccessToken()` (not a raw Keychain read): the Socket.io
    // handshake replays whatever token it was handed, with no 401-retry
    // layer, so a JWT past its 15-min TTL must be refreshed *before*
    // the handshake — otherwise the `/customer` middleware rejects with
    // TOKEN_EXPIRED every time a tracking screen opens late.
    dependencies.realtimeClient = .live(
      baseURL: configuration.realtimeBaseURL,
      accessToken: { [apiClient] in try await apiClient.validAccessToken() }
    )
    dependencies.orderCacheClient = .live()
    dependencies.cartIdStoreClient = .live()
    dependencies.urlOpenerClient = .live
    dependencies.mapClient = .live
    dependencies.pushNotificationClient = .live
    dependencies.geocodingClient = .live
  }
}
