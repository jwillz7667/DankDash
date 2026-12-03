import XCTest
import Foundation
import ComposableArchitecture
import DankDashDomain
import DankDashNetwork
import DankDashStorage
@testable import DankDashFeatures

@MainActor
final class DriverRootFeatureTests: XCTestCase {

  // MARK: - Bootstrap

  func test_onAppear_noSession_landsOnAuth() async {
    let store = TestStore(initialState: DriverRootFeature.State()) {
      DriverRootFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      $0.tokenStore = TokenStore(
        loadAccess: { nil },
        loadRefresh: { nil },
        persist: { _ in },
        clear: {}
      )
    }
    await store.send(.onAppear)
    await store.receive(\.bootstrapResolved) {
      $0.screen = .auth
    }
  }

  func test_onAppear_withSession_driverPassed_landsOnShift() async {
    let driver = Self.passedDriver()
    let store = TestStore(initialState: DriverRootFeature.State()) {
      DriverRootFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      $0.tokenStore = TokenStore(
        loadAccess: { "access" },
        loadRefresh: { "refresh" },
        persist: { _ in },
        clear: {}
      )
      $0.driverAppAPIClient = DriverAppAPIClient(
        getMe: { driver },
        getCurrentRoute: { throw DriverAPIError.unimplemented("getCurrentRoute") },
        getEarnings: { _ in throw DriverAPIError.unimplemented("getEarnings") },
        getShifts: { throw DriverAPIError.unimplemented("getShifts") }
      )
    }
    store.exhaustivity = .off

    // Persistent login: a stored session loads the driver straight away —
    // no unlock gate.
    await store.send(.onAppear)
    await store.skipReceivedActions()
    XCTAssertEqual(store.state.screen, .shift)
    XCTAssertEqual(store.state.driver, driver)
    XCTAssertEqual(store.state.shift.driver, driver)
  }

  func test_onAppear_withSession_driverPending_landsOnOnboarding() async {
    let pending = Self.passedDriver(backgroundCheckPassedAt: nil)
    let store = TestStore(initialState: DriverRootFeature.State()) {
      DriverRootFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      $0.tokenStore = TokenStore(
        loadAccess: { "access" },
        loadRefresh: { "refresh" },
        persist: { _ in },
        clear: {}
      )
      $0.driverAppAPIClient = DriverAppAPIClient(
        getMe: { pending },
        getCurrentRoute: { throw DriverAPIError.unimplemented("getCurrentRoute") },
        getEarnings: { _ in throw DriverAPIError.unimplemented("getEarnings") },
        getShifts: { throw DriverAPIError.unimplemented("getShifts") }
      )
    }
    store.exhaustivity = .off

    await store.send(.onAppear)
    await store.skipReceivedActions()
    XCTAssertEqual(store.state.screen, .onboarding)
    XCTAssertEqual(store.state.driver, pending)
    XCTAssertEqual(store.state.onboarding.driver, pending)
  }

  func test_onAppear_withSession_endpoint404_landsOnOnboardingWithNoDriver() async {
    let store = TestStore(initialState: DriverRootFeature.State()) {
      DriverRootFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      $0.tokenStore = TokenStore(
        loadAccess: { "access" },
        loadRefresh: { "refresh" },
        persist: { _ in },
        clear: {}
      )
      $0.driverAppAPIClient = DriverAppAPIClient(
        getMe: { throw DriverAppAPIError.endpointNotYetAvailable },
        getCurrentRoute: { throw DriverAPIError.unimplemented("getCurrentRoute") },
        getEarnings: { _ in throw DriverAPIError.unimplemented("getEarnings") },
        getShifts: { throw DriverAPIError.unimplemented("getShifts") }
      )
    }
    store.exhaustivity = .off

    await store.send(.onAppear)
    await store.skipReceivedActions()
    XCTAssertEqual(store.state.screen, .onboarding)
    XCTAssertNil(store.state.driver, "404 means no driver record yet")
  }

  func test_onAppear_withSession_serverFailure_keepsLoadingDriverWithBanner() async {
    let envelope = ErrorEnvelope(error: .init(code: "INTERNAL", message: "Down for maintenance"))
    let store = TestStore(initialState: DriverRootFeature.State()) {
      DriverRootFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      $0.tokenStore = TokenStore(
        loadAccess: { "access" },
        loadRefresh: { "refresh" },
        persist: { _ in },
        clear: {}
      )
      $0.driverAppAPIClient = DriverAppAPIClient(
        getMe: { throw APIError.server(status: 500, envelope: envelope) },
        getCurrentRoute: { throw DriverAPIError.unimplemented("getCurrentRoute") },
        getEarnings: { _ in throw DriverAPIError.unimplemented("getEarnings") },
        getShifts: { throw DriverAPIError.unimplemented("getShifts") }
      )
    }
    store.exhaustivity = .off

    await store.send(.onAppear)
    await store.skipReceivedActions()
    XCTAssertEqual(store.state.screen, .loadingDriver, "real failure pins us on the loading screen so retry stays visible")
    XCTAssertEqual(store.state.driverLoadError, "Down for maintenance")
  }

  // MARK: - Deep links across bootstrap

  func test_deepLinkDuringBootstrap_survivesAndReplaysIntoOfferSheet() async {
    // Cold-start APNs path: an offer push arrives while the app is still
    // bootstrapping a stored session. It must stash (no gate to pass) and
    // replay into the offer's accept step once the driver record loads.
    let orderId = UUID(uuidString: "11111111-2222-3333-4444-555555555555")!
    let url = URL(string: "dankdasher://offer/\(orderId.uuidString)")!
    let driver = Self.passedDriver()
    let store = TestStore(initialState: DriverRootFeature.State()) {
      DriverRootFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      $0.tokenStore = TokenStore(
        loadAccess: { "access" },
        loadRefresh: { "refresh" },
        persist: { _ in },
        clear: {}
      )
      $0.driverAppAPIClient = DriverAppAPIClient(
        getMe: { driver },
        getCurrentRoute: { throw DriverAPIError.unimplemented("getCurrentRoute") },
        getEarnings: { _ in throw DriverAPIError.unimplemented("getEarnings") },
        getShifts: { throw DriverAPIError.unimplemented("getShifts") }
      )
      $0.offerSubscriptionClient = Self.pendingOffers([Self.offer(orderId: orderId)])
    }
    store.exhaustivity = .off

    // Offer push arrives during bootstrap — stash, don't route yet.
    await store.send(.deepLinkReceived(url))
    XCTAssertEqual(store.state.pendingDeepLinkURL, url)

    await store.send(.onAppear)
    await store.skipReceivedActions()

    XCTAssertEqual(store.state.screen, .shift)
    XCTAssertNil(store.state.activeRoute, "an offer link never starts the route without accept")
    XCTAssertEqual(store.state.shift.presentedOffer?.offer.orderId, orderId)
    XCTAssertNil(store.state.pendingDeepLinkURL, "stashed URL consumed on replay")
  }

  // MARK: - Auth screen toggles

  func test_authScreenSelected_swapsBetweenLoginAndSignUp() async {
    let store = TestStore(initialState: DriverRootFeature.State(screen: .auth)) {
      DriverRootFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
    }
    await store.send(.authSignUpScreenSelected) {
      $0.authScreen = .signUp
    }
    await store.send(.authLoginScreenSelected) {
      $0.authScreen = .login
    }
  }

  func test_authForgotPasswordTapped_pushesForgotPassword() async {
    let store = TestStore(
      initialState: DriverRootFeature.State(
        screen: .auth,
        login: LoginFeature.State(email: "driver@dankdash.com")
      )
    ) {
      DriverRootFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
    }
    await store.send(.authForgotPasswordTapped) {
      $0.authScreen = .forgotPassword
      $0.forgotPassword = ForgotPasswordFeature.State(email: "driver@dankdash.com")
    }
  }

  func test_forgotPasswordDismissed_clearsAndReturnsToLogin() async {
    let store = TestStore(
      initialState: DriverRootFeature.State(
        screen: .auth,
        forgotPassword: ForgotPasswordFeature.State(email: "driver@dankdash.com"),
        authScreen: .forgotPassword
      )
    ) {
      DriverRootFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
    }
    await store.send(.forgotPassword(.delegate(.dismissed))) {
      $0.forgotPassword = nil
      $0.authScreen = .login
    }
  }

  // MARK: - Login / sign-up success path

  func test_loginAuthenticated_loadsDriverAndRoutesToShift() async {
    let user = Self.user()
    let tokens = Self.tokens()
    let driver = Self.passedDriver()
    let store = TestStore(initialState: DriverRootFeature.State(screen: .auth)) {
      DriverRootFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      $0.driverAppAPIClient = DriverAppAPIClient(
        getMe: { driver },
        getCurrentRoute: { throw DriverAPIError.unimplemented("getCurrentRoute") },
        getEarnings: { _ in throw DriverAPIError.unimplemented("getEarnings") },
        getShifts: { throw DriverAPIError.unimplemented("getShifts") }
      )
    }
    store.exhaustivity = .off

    await store.send(.login(.delegate(.authenticated(user: user, tokens: tokens))))
    await store.skipReceivedActions()
    XCTAssertEqual(store.state.signedInUser, user)
    XCTAssertEqual(store.state.screen, .shift)
    XCTAssertEqual(store.state.driver, driver)
  }

  func test_signUpRegistered_loadsDriverAndRoutesToOnboarding() async {
    let user = Self.user()
    let tokens = Self.tokens()
    let store = TestStore(initialState: DriverRootFeature.State(screen: .auth, authScreen: .signUp)) {
      DriverRootFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      $0.driverAppAPIClient = DriverAppAPIClient(
        getMe: { throw DriverAppAPIError.endpointNotYetAvailable },
        getCurrentRoute: { throw DriverAPIError.unimplemented("getCurrentRoute") },
        getEarnings: { _ in throw DriverAPIError.unimplemented("getEarnings") },
        getShifts: { throw DriverAPIError.unimplemented("getShifts") }
      )
    }
    store.exhaustivity = .off

    await store.send(.signUp(.delegate(.registered(user: user, tokens: tokens))))
    await store.skipReceivedActions()
    XCTAssertEqual(store.state.signedInUser, user)
    XCTAssertEqual(store.state.screen, .onboarding, "new signup with no driver record routes to onboarding")
  }

  // MARK: - Retry

  func test_driverLoadRetryTapped_refetches() async {
    let driver = Self.passedDriver()
    let store = TestStore(
      initialState: DriverRootFeature.State(
        screen: .loadingDriver,
        driverLoadError: "Down for maintenance"
      )
    ) {
      DriverRootFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      $0.driverAppAPIClient = DriverAppAPIClient(
        getMe: { driver },
        getCurrentRoute: { throw DriverAPIError.unimplemented("getCurrentRoute") },
        getEarnings: { _ in throw DriverAPIError.unimplemented("getEarnings") },
        getShifts: { throw DriverAPIError.unimplemented("getShifts") }
      )
    }
    store.exhaustivity = .off

    await store.send(.driverLoadRetryTapped) {
      $0.driverLoadError = nil
    }
    await store.skipReceivedActions()
    XCTAssertEqual(store.state.screen, .shift)
    XCTAssertEqual(store.state.driver, driver)
  }

  func test_driverLoadRetryTapped_whenNotLoading_isNoOp() async {
    let store = TestStore(initialState: DriverRootFeature.State(screen: .shift)) {
      DriverRootFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
    }
    await store.send(.driverLoadRetryTapped)
  }

  // MARK: - Onboarding complete

  func test_onboardingComplete_routesToShift() async {
    let driver = Self.passedDriver()
    let store = TestStore(
      initialState: DriverRootFeature.State(
        screen: .onboarding,
        onboarding: DriverOnboardingFeature.State(step: .pending)
      )
    ) {
      DriverRootFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
    }
    await store.send(.onboarding(.delegate(.onboardingComplete(driver)))) {
      $0.driver = driver
      $0.shift = DriverShiftFeature.State(driver: driver)
      $0.screen = .shift
    }
  }

  // MARK: - Earnings push/pop

  func test_openEarningsDetail_pushesEarningsScreen() async {
    let driver = Self.passedDriver()
    let store = TestStore(
      initialState: DriverRootFeature.State(
        screen: .shift,
        driver: driver,
        shift: DriverShiftFeature.State(driver: driver)
      )
    ) {
      DriverRootFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
    }
    await store.send(.shift(.delegate(.openEarningsDetail))) {
      $0.earnings = DriverEarningsFeature.State()
      $0.screen = .earnings
    }
  }

  func test_earningsDismissed_popsBackToShift() async {
    let store = TestStore(
      initialState: DriverRootFeature.State(
        screen: .earnings,
        earnings: DriverEarningsFeature.State()
      )
    ) {
      DriverRootFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
    }
    await store.send(.earningsDismissed) {
      $0.earnings = nil
      $0.screen = .shift
    }
  }

  // MARK: - Sign out

  /// M-22: sign-out while online used to leave CoreLocation, the heartbeat
  /// and offer streams running and the server shift open. The teardown now
  /// stops every shift effect, ends the shift while the session is still
  /// valid, wipes the local shift snapshot and onboarding files, and only
  /// then revokes the server session.
  func test_signOutTapped_whileOnline_runsFullShiftTeardownInOrder() async {
    let calls = LockIsolated<[String]>([])
    let coordinate = Coordinate(latitude: 44.98, longitude: -93.27)
    let driver = Self.passedDriver(currentStatus: .online)
    var shift = DriverShiftFeature.State(
      driver: driver,
      activeShift: DriverShift(
        id: UUID(uuidString: "00000000-0000-0000-0000-0000000000c1")!,
        driverId: driver.id,
        startedAt: Date(timeIntervalSince1970: 1_700_000_000),
        endedAt: nil,
        startingLocation: nil,
        endingLocation: nil,
        totalMiles: nil,
        totalDeliveries: 0,
        totalEarningsCents: 0
      ),
      currentCoordinate: coordinate
    )
    shift.lastIdlePublishAt = Date(timeIntervalSince1970: 1_700_000_000)
    let store = TestStore(
      initialState: DriverRootFeature.State(
        screen: .shift,
        signedInUser: Self.user(),
        driver: driver,
        shift: shift
      )
    ) {
      DriverRootFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      $0.backgroundLocationClient.endUpdates = { calls.withValue { $0.append("endUpdates") } }
      $0.driverRealtimeClient.disconnect = { calls.withValue { $0.append("disconnect") } }
      $0.driverShiftAPIClient.endShift = { coord in
        calls.withValue { $0.append("endShift:\(coord.latitude)") }
        throw DriverAPIError.unimplemented("endShift result not needed")
      }
      $0.driverSessionStoreClient.clear = { calls.withValue { $0.append("sessionStore.clear") } }
      $0.documentDraftStoreClient.clearAll = { calls.withValue { $0.append("documents.clearAll") } }
      $0.driverApplicationDraftStoreClient.clear = { calls.withValue { $0.append("draft.clear") } }
      $0.sessionClient = SessionClient(
        didSignIn: {},
        signOut: { calls.withValue { $0.append("signOut") } },
        discardLocalSession: {},
        invalidations: { AsyncStream { $0.finish() } }
      )
    }
    store.exhaustivity = .off

    await store.send(.signOutTapped)
    await store.finish()

    XCTAssertEqual(store.state.screen, .auth)
    XCTAssertNil(store.state.shift.activeShift)
    XCTAssertEqual(calls.value, [
      "endUpdates",
      "disconnect",
      "endShift:44.98",
      "sessionStore.clear",
      "documents.clearAll",
      "draft.clear",
      "signOut",
    ])
  }

  func test_sessionInvalidated_tearsDownLocallyWithoutServerCalls() async {
    let calls = LockIsolated<[String]>([])
    let (invalidations, continuation) = AsyncStream<SessionInvalidationReason>.makeStream()
    let driver = Self.passedDriver(currentStatus: .online)
    let store = TestStore(initialState: DriverRootFeature.State()) {
      DriverRootFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      $0.backgroundLocationClient.endUpdates = { calls.withValue { $0.append("endUpdates") } }
      $0.driverRealtimeClient.disconnect = { calls.withValue { $0.append("disconnect") } }
      $0.driverShiftAPIClient.endShift = { _ in
        calls.withValue { $0.append("endShift") }
        throw DriverAPIError.unimplemented("endShift")
      }
      $0.driverSessionStoreClient.clear = { calls.withValue { $0.append("sessionStore.clear") } }
      $0.sessionClient = SessionClient(
        didSignIn: {},
        signOut: { calls.withValue { $0.append("signOut") } },
        discardLocalSession: {},
        invalidations: { invalidations },
        didInvalidate: { calls.withValue { $0.append("didInvalidate") } }
      )
      $0.driverAppAPIClient = DriverAppAPIClient(
        getMe: { driver },
        getCurrentRoute: { throw DriverAPIError.unimplemented("getCurrentRoute") },
        getEarnings: { _ in throw DriverAPIError.unimplemented("getEarnings") },
        getShifts: { throw DriverAPIError.unimplemented("getShifts") }
      )
      $0.tokenStore = TokenStore(
        loadAccess: { "access" },
        loadRefresh: { "refresh" },
        persist: { _ in },
        clear: {}
      )
    }
    store.exhaustivity = .off

    await store.send(.onAppear)
    await store.receive(\.driverLoaded.success)
    XCTAssertEqual(store.state.screen, .shift)

    continuation.yield(.unauthorized)
    await store.receive(\.sessionInvalidated)
    continuation.finish()
    await store.finish()

    XCTAssertEqual(store.state.screen, .auth)
    XCTAssertNil(store.state.signedInUser)
    XCTAssertEqual(
      calls.value.filter { $0 != "documents.clearAll" && $0 != "draft.clear" },
      ["endUpdates", "disconnect", "sessionStore.clear", "didInvalidate"],
      "No endShift and no server sign-out: the session is already gone. The push registration id is forgotten (M-20)."
    )
  }

  func test_endShiftCoordinate_offlineShift_isNil() {
    XCTAssertNil(DriverRootFeature.endShiftCoordinate(for: DriverShiftFeature.State()))
  }

  func test_signOutTapped_clearsStateAndTokens() async {
    let driver = Self.passedDriver()
    let storage = TokenStorage()
    let disconnected = DisconnectRecorder()
    let signedOut = LockIsolated(0)
    let store = TestStore(
      initialState: DriverRootFeature.State(
        screen: .shift,
        login: LoginFeature.State(email: "driver@dankdash.com"),
        signedInUser: Self.user(),
        driver: driver,
        onboarding: DriverOnboardingFeature.State(driver: driver),
        shift: DriverShiftFeature.State(driver: driver),
        earnings: DriverEarningsFeature.State(),
        driverLoadError: "stale error"
      )
    ) {
      DriverRootFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      $0.tokenStore = TokenStore(
        loadAccess: { await storage.access },
        loadRefresh: { await storage.refresh },
        persist: { _ in },
        clear: { await storage.clear() }
      )
      $0.driverRealtimeClient.disconnect = { await disconnected.record() }
      $0.sessionClient = SessionClient(
        didSignIn: {},
        signOut: {
          signedOut.withValue { $0 += 1 }
          await storage.clear()
        },
        discardLocalSession: {},
        invalidations: { AsyncStream { $0.finish() } }
      )
    }
    store.exhaustivity = .off

    await store.send(.signOutTapped)
    await store.finish()
    XCTAssertEqual(signedOut.value, 1, "Sign-out goes through the session client (push DELETE + logout).")
    XCTAssertNil(store.state.signedInUser)
    XCTAssertNil(store.state.driver)
    XCTAssertNil(store.state.driverLoadError)
    XCTAssertNil(store.state.earnings)
    XCTAssertEqual(store.state.screen, DriverRootFeature.State.Screen.auth)
    XCTAssertEqual(store.state.authScreen, DriverRootFeature.State.AuthScreen.login)
    XCTAssertEqual(store.state.login, LoginFeature.State())
    XCTAssertNil(store.state.shift.driver, "shift state is reset — no driver carried across")
    XCTAssertNil(store.state.shift.activeShift)
    XCTAssertEqual(store.state.onboarding.step, .welcome, "onboarding rewinds to first step on sign-out")
    XCTAssertNil(store.state.onboarding.driver)
    let cleared = await storage.clearedCount
    XCTAssertEqual(cleared, 1)
    let socketTeardowns = await disconnected.count
    XCTAssertEqual(
      socketTeardowns, 1,
      "Driver realtime socket must be torn down on sign-out — its reconnect replays the old JWT."
    )
  }

  /// M-22 / H-21: onboarding is a plain `Scope`, so resetting its state
  /// used to cancel nothing. The pending-review poll kept calling
  /// `GET /v1/driver/me` (and could hand `.onboardingComplete` to the next
  /// session), and a document save that was still copying wrote the ID
  /// image after the sign-out wipe. Both now stop, and a copy that could
  /// not be interrupted is deleted once it lands.
  func test_signOutTapped_cancelsOnboardingPollAndInFlightDocumentSave() async throws {
    let fileManager = FileManager.default
    let root = fileManager.temporaryDirectory
      .appendingPathComponent("driver-root-\(UUID().uuidString)", isDirectory: true)
    try fileManager.createDirectory(at: root, withIntermediateDirectories: true)
    addTeardownBlock { try FileManager.default.removeItem(at: root) }
    let source = root.appendingPathComponent("license.jpg")
    let bytes = Data(repeating: 0xD8, count: 1_024)
    try bytes.write(to: source)
    let staging = root.appendingPathComponent("staging", isDirectory: true)
    let realDocuments = DocumentDraftStoreClient.live(store: DocumentDraftStore(directory: staging))

    let clock = TestClock()
    let pendingDriver = Self.passedDriver(backgroundCheckPassedAt: nil)
    let clearedDriver = Self.passedDriver()
    let sessionEnded = LockIsolated(false)
    let getMeCalls = LockIsolated(0)
    let uploads = LockIsolated(0)
    let saveGate = LockIsolated<CheckedContinuation<Void, Never>?>(nil)
    let (saveStarted, saveStartedContinuation) = AsyncStream<Void>.makeStream()
    let (saveFinished, saveFinishedContinuation) = AsyncStream<Void>.makeStream()
    let (teardownDone, teardownDoneContinuation) = AsyncStream<Void>.makeStream()

    let store = TestStore(
      initialState: DriverRootFeature.State(
        screen: .onboarding,
        signedInUser: Self.user(),
        driver: pendingDriver,
        onboarding: DriverOnboardingFeature.State(driver: pendingDriver)
      )
    ) {
      DriverRootFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      $0.continuousClock = clock
      $0.uuid = .incrementing
      $0.driverAppAPIClient = DriverAppAPIClient(
        getMe: {
          getMeCalls.withValue { $0 += 1 }
          // An admin clears the check right after sign-out: a surviving
          // poll would route the signed-out app to the shift home.
          return sessionEnded.value ? clearedDriver : pendingDriver
        },
        getCurrentRoute: { throw DriverAPIError.unimplemented("getCurrentRoute") },
        getEarnings: { _ in throw DriverAPIError.unimplemented("getEarnings") },
        getShifts: { throw DriverAPIError.unimplemented("getShifts") }
      )
      $0.documentDraftStoreClient = DocumentDraftStoreClient(
        saveDocument: { draftId, documentId, slot, url, mimeType, capturedAt, size in
          // A file copy does not observe cancellation: hold it until the
          // sign-out wipe is done, then let it write.
          await withCheckedContinuation { continuation in
            saveGate.setValue(continuation)
            saveStartedContinuation.yield()
          }
          let stored = try await realDocuments.saveDocument(draftId, documentId, slot, url, mimeType, capturedAt, size)
          saveFinishedContinuation.yield()
          return stored
        },
        removeDocument: realDocuments.removeDocument,
        clear: realDocuments.clear,
        clearAll: realDocuments.clearAll
      )
      $0.driverDocumentUploadClient = DriverDocumentUploadClient { _, _, _, _ in
        uploads.withValue { $0 += 1 }
        return "driver-applications/u1/license/k.jpg"
      }
      $0.driverApplicationDraftStoreClient = DriverApplicationDraftStoreClient(
        read: { nil },
        write: { _ in },
        clear: {}
      )
      $0.backgroundLocationClient.endUpdates = {}
      $0.driverRealtimeClient.disconnect = {}
      $0.driverSessionStoreClient.clear = {}
      $0.sessionClient = SessionClient(
        didSignIn: {},
        signOut: { teardownDoneContinuation.yield() },
        discardLocalSession: {},
        invalidations: { AsyncStream { $0.finish() } }
      )
    }
    store.exhaustivity = .off

    await store.send(.onboarding(.onAppear))
    await store.receive(\.onboarding.pendingPollResponse.success)
    await store.send(.onboarding(.documentPicked(
      slot: .driversLicense,
      document: PickedDocument(
        url: source,
        mimeType: "image/jpeg",
        sizeBytes: bytes.count,
        capturedAt: Date(timeIntervalSince1970: 1_700_000_000)
      )
    )))
    var started = saveStarted.makeAsyncIterator()
    _ = await started.next()

    let pollsBeforeSignOut = getMeCalls.value
    sessionEnded.setValue(true)
    await store.send(.signOutTapped)
    var teardown = teardownDone.makeAsyncIterator()
    _ = await teardown.next()

    // The copy lands after the wipe.
    saveGate.value?.resume()
    var finished = saveFinished.makeAsyncIterator()
    _ = await finished.next()
    var leftovers = Self.regularFiles(under: staging)
    for _ in 0..<100 where !leftovers.isEmpty {
      try await Task.sleep(for: .milliseconds(20))
      leftovers = Self.regularFiles(under: staging)
    }

    // Three poll intervals pass with nobody signed in.
    await clock.advance(by: .seconds(90))
    await store.finish()

    XCTAssertEqual(leftovers, [], "no ID image outlives the session")
    XCTAssertEqual(getMeCalls.value, pollsBeforeSignOut, "the pending-review poll stopped at sign-out")
    XCTAssertEqual(uploads.value, 0, "nothing is uploaded after sign-out")
    XCTAssertEqual(store.state.screen, .auth)
    XCTAssertNil(store.state.driver)
    XCTAssertTrue(store.state.onboarding.draft.documents.isEmpty)
    XCTAssertEqual(store.state.onboarding.step, .welcome)
  }

  // MARK: - Deep link

  func test_deepLinkReceived_stashesURL() async {
    let url = URL(string: "dankdasher://offer/abc")!
    let store = TestStore(initialState: DriverRootFeature.State(screen: .shift)) {
      DriverRootFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
    }
    await store.send(.deepLinkReceived(url)) {
      $0.pendingDeepLinkURL = url
    }
    await store.send(.deepLinkConsumed) {
      $0.pendingDeepLinkURL = nil
    }
  }

  /// L-23: `dankdasher://offer/<id>` used to start the active route with no
  /// accept call. It now opens the offer's accept sheet.
  func test_deepLinkReceived_offerURLWhileOnShift_opensOfferAcceptStep() async {
    let orderId = UUID(uuidString: "11111111-2222-3333-4444-555555555555")!
    let url = URL(string: "dankdasher://offer/\(orderId.uuidString)")!
    let store = TestStore(initialState: DriverRootFeature.State(screen: .shift)) {
      DriverRootFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      $0.offerSubscriptionClient = Self.pendingOffers([Self.offer(orderId: orderId)])
    }
    store.exhaustivity = .off

    await store.send(.deepLinkReceived(url))
    await store.skipReceivedActions()
    XCTAssertEqual(store.state.screen, .shift)
    XCTAssertNil(store.state.activeRoute)
    XCTAssertEqual(store.state.shift.presentedOffer?.offer.orderId, orderId)
    XCTAssertNil(
      store.state.pendingDeepLinkURL,
      "consumed on successful route — must not replay on next bootstrap"
    )
  }

  func test_deepLinkReceived_offerNoLongerPending_bannersOnShift() async {
    let orderId = UUID()
    let url = URL(string: "dankdasher://offer/\(orderId.uuidString)")!
    let store = TestStore(initialState: DriverRootFeature.State(screen: .shift)) {
      DriverRootFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      $0.offerSubscriptionClient = Self.pendingOffers([])
    }
    store.exhaustivity = .off

    await store.send(.deepLinkReceived(url))
    await store.skipReceivedActions()
    XCTAssertNil(store.state.activeRoute)
    XCTAssertNil(store.state.shift.presentedOffer)
    XCTAssertEqual(store.state.shift.errorBanner, "That offer is no longer available.")
  }

  func test_deepLinkReceived_offerURLWhileBootstrapping_stashesUntilShiftLands() async {
    let orderId = UUID(uuidString: "11111111-2222-3333-4444-555555555555")!
    let url = URL(string: "dankdasher://offer/\(orderId.uuidString)")!
    let store = TestStore(
      initialState: DriverRootFeature.State(screen: .bootstrapping)
    ) {
      DriverRootFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
    }

    await store.send(.deepLinkReceived(url)) {
      $0.pendingDeepLinkURL = url
    }
    XCTAssertEqual(store.state.screen, .bootstrapping)
    XCTAssertNil(store.state.activeRoute)
  }

  func test_deepLinkReceived_malformedURL_leavesURLStashedWithoutRouting() async {
    let url = URL(string: "dankdasher://offer/not-a-uuid")!
    let store = TestStore(initialState: DriverRootFeature.State(screen: .shift)) {
      DriverRootFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
    }

    await store.send(.deepLinkReceived(url)) {
      $0.pendingDeepLinkURL = url
    }
    XCTAssertEqual(store.state.screen, .shift)
    XCTAssertNil(store.state.activeRoute)
  }

  func test_driverLoaded_replaysStashedOfferURL() async {
    let orderId = UUID(uuidString: "11111111-2222-3333-4444-555555555555")!
    let url = URL(string: "dankdasher://offer/\(orderId.uuidString)")!
    let driver = Self.passedDriver()
    let store = TestStore(
      initialState: DriverRootFeature.State(
        screen: .loadingDriver,
        pendingDeepLinkURL: url
      )
    ) {
      DriverRootFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      $0.driverAppAPIClient = DriverAppAPIClient(
        getMe: { driver },
        getCurrentRoute: { throw DriverAPIError.unimplemented("getCurrentRoute") },
        getEarnings: { _ in throw DriverAPIError.unimplemented("getEarnings") },
        getShifts: { throw DriverAPIError.unimplemented("getShifts") }
      )
      $0.offerSubscriptionClient = Self.pendingOffers([Self.offer(orderId: orderId)])
    }
    store.exhaustivity = .off

    await store.send(.driverLoaded(.success(driver)))
    await store.skipReceivedActions()
    XCTAssertEqual(store.state.screen, .shift)
    XCTAssertNil(store.state.activeRoute)
    XCTAssertEqual(store.state.shift.presentedOffer?.offer.orderId, orderId)
    XCTAssertNil(store.state.pendingDeepLinkURL, "stashed URL consumed on replay")
  }

  // MARK: - Active-delivery resume

  func test_driverLoaded_withActiveOrder_resumesActiveRoute() async {
    let orderId = UUID(uuidString: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee")!
    let driver = Self.passedDriver(currentStatus: .enRoutePickup, currentOrderId: orderId)
    let store = TestStore(
      initialState: DriverRootFeature.State(screen: .loadingDriver)
    ) {
      DriverRootFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
    }
    store.exhaustivity = .off

    await store.send(.driverLoaded(.success(driver)))
    await store.skipReceivedActions()
    XCTAssertEqual(store.state.screen, .activeRoute)
    XCTAssertEqual(store.state.activeRoute?.orderId, orderId)
    XCTAssertNotNil(store.state.shift, "shift stays mounted under the route")
  }

  func test_driverLoaded_withActiveOrder_dropsStaleOfferDeepLink() async {
    let activeOrderId = UUID(uuidString: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee")!
    let staleOfferId = UUID(uuidString: "99999999-8888-7777-6666-555555555555")!
    let url = URL(string: "dankdasher://offer/\(staleOfferId.uuidString)")!
    let driver = Self.passedDriver(currentStatus: .enRoutePickup, currentOrderId: activeOrderId)
    let store = TestStore(
      initialState: DriverRootFeature.State(
        screen: .loadingDriver,
        pendingDeepLinkURL: url
      )
    ) {
      DriverRootFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
    }
    store.exhaustivity = .off

    await store.send(.driverLoaded(.success(driver)))
    await store.skipReceivedActions()
    XCTAssertEqual(store.state.screen, .activeRoute)
    XCTAssertEqual(
      store.state.activeRoute?.orderId,
      activeOrderId,
      "live delivery wins over a stashed offer link"
    )
    XCTAssertNil(store.state.pendingDeepLinkURL, "stale offer link is consumed, not replayed")
  }

  func test_shiftResumeActiveDeliveryDelegate_routesToActiveRoute() async {
    let orderId = UUID(uuidString: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee")!
    let driver = Self.passedDriver(currentStatus: .enRoutePickup, currentOrderId: orderId)
    let store = TestStore(
      initialState: DriverRootFeature.State(
        screen: .shift,
        driver: driver,
        shift: DriverShiftFeature.State(driver: driver)
      )
    ) {
      DriverRootFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
    }
    store.exhaustivity = .off

    await store.send(.shift(.delegate(.resumeActiveDelivery(orderId: orderId))))
    await store.skipReceivedActions()
    XCTAssertEqual(store.state.screen, .activeRoute)
    XCTAssertEqual(store.state.activeRoute?.orderId, orderId)
  }

  // MARK: - Shift offer-accepted delegate

  func test_shiftAcceptedOfferDelegate_routesToActiveRoute() async {
    let orderId = UUID(uuidString: "11111111-2222-3333-4444-555555555555")!
    let driver = Self.passedDriver()
    let store = TestStore(
      initialState: DriverRootFeature.State(
        screen: .shift,
        driver: driver,
        shift: DriverShiftFeature.State(driver: driver)
      )
    ) {
      DriverRootFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
    }
    store.exhaustivity = .off

    await store.send(.shift(.delegate(.acceptedOffer(orderId: orderId))))
    await store.skipReceivedActions()
    XCTAssertEqual(store.state.screen, .activeRoute)
    XCTAssertEqual(store.state.activeRoute?.orderId, orderId)
  }

  // MARK: - Active route / ID scan / Delivery complete graph

  func test_startActiveRoute_setsActiveRouteStateAndScreen() async {
    let orderId = UUID()
    let store = TestStore(
      initialState: DriverRootFeature.State(screen: .shift)
    ) {
      DriverRootFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
    }
    store.exhaustivity = .off

    await store.send(.startActiveRoute(orderId: orderId))
    XCTAssertEqual(store.state.screen, .activeRoute)
    XCTAssertEqual(store.state.activeRoute?.orderId, orderId)
    XCTAssertNil(store.state.idScan)
    XCTAssertNil(store.state.deliveryComplete)
  }

  /// M-24: leaving the scan screen and coming back used to reset the
  /// attempt counter to zero.
  func test_idScanReentry_keepsAttemptsUsedForTheOrder() async {
    let orderId = UUID()
    let handoff = DeliveryHandoff(orderId: orderId, passed: false, verificationId: nil, scannedAt: nil)
    let store = TestStore(
      initialState: DriverRootFeature.State(
        screen: .idScan,
        activeRoute: ActiveRouteFeature.State(orderId: orderId),
        idScan: IDScanFeature.State(orderId: orderId, idScan: handoff)
      )
    ) {
      DriverRootFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
    }
    store.exhaustivity = .off

    // Two failed attempts on the scan screen.
    await store.send(.idScan(.sdkOutcomeReceived(.error(reason: "camera failed"))))
    await store.send(.idScan(.sdkOutcomeReceived(.error(reason: "camera failed"))))
    XCTAssertEqual(store.state.idScanAttemptsByOrder[orderId], 2)

    // Back out, then the route is re-entered and requests the scan again.
    await store.send(.idScan(.backTapped))
    await store.skipReceivedActions()
    XCTAssertNil(store.state.idScan)
    await store.send(.startActiveRoute(orderId: orderId))
    await store.send(.activeRoute(.delegate(.requestedIdScan(orderId: orderId, idScan: handoff))))

    XCTAssertEqual(store.state.idScan?.attempts, 2, "re-entry resumes the order's attempt count")
  }

  func test_activeRouteRequestedIdScan_routesToIdScan() async {
    let orderId = UUID()
    let handoff = DeliveryHandoff(
      orderId: orderId,
      passed: false,
      verificationId: nil,
      scannedAt: nil
    )
    let store = TestStore(
      initialState: DriverRootFeature.State(
        screen: .activeRoute,
        activeRoute: ActiveRouteFeature.State(orderId: orderId)
      )
    ) {
      DriverRootFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
    }
    store.exhaustivity = .off

    await store.send(.activeRoute(.delegate(.requestedIdScan(orderId: orderId, idScan: handoff))))
    XCTAssertEqual(store.state.screen, .idScan)
    XCTAssertEqual(store.state.idScan?.orderId, orderId)
    XCTAssertEqual(store.state.idScan?.idScan, handoff)
  }

  func test_activeRouteDismissed_popsToShift() async {
    let orderId = UUID()
    let store = TestStore(
      initialState: DriverRootFeature.State(
        screen: .activeRoute,
        activeRoute: ActiveRouteFeature.State(orderId: orderId)
      )
    ) {
      DriverRootFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
    }
    store.exhaustivity = .off

    await store.send(.activeRoute(.delegate(.dismissed(orderId: orderId))))
    XCTAssertEqual(store.state.screen, .shift)
    XCTAssertNil(store.state.activeRoute)
  }

  func test_activeRouteCanceledDelivery_popsToShiftAndRefreshes() async {
    let orderId = UUID()
    let driver = Self.passedDriver()
    let store = TestStore(
      initialState: DriverRootFeature.State(
        screen: .activeRoute,
        driver: driver,
        shift: DriverShiftFeature.State(driver: driver),
        activeRoute: ActiveRouteFeature.State(orderId: orderId)
      )
    ) {
      DriverRootFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
    }
    store.exhaustivity = .off

    await store.send(.activeRoute(.delegate(.canceledDelivery(orderId: orderId))))
    XCTAssertEqual(store.state.screen, .shift)
    XCTAssertNil(store.state.activeRoute)
    // The chained `.shift(.onAppear)` refresh runs against the stubbed
    // dependencies; its internals are covered by DriverShiftFeatureTests.
    await store.finish()
  }

  func test_idScanConfirmed_routesToDeliveryComplete() async {
    let orderId = UUID()
    let route = Self.activeRoute(orderId: orderId)
    let handoff = DeliveryHandoff(
      orderId: orderId,
      passed: true,
      verificationId: "veriff-123",
      scannedAt: Date(timeIntervalSince1970: 1_700_000_000)
    )
    let store = TestStore(
      initialState: DriverRootFeature.State(
        screen: .idScan,
        activeRoute: ActiveRouteFeature.State(orderId: orderId, route: route),
        idScan: IDScanFeature.State(orderId: orderId, idScan: handoff, route: route)
      )
    ) {
      DriverRootFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
    }
    store.exhaustivity = .off

    await store.send(.idScan(.delegate(.confirmed(orderId: orderId, idScan: handoff))))
    XCTAssertEqual(store.state.screen, .deliveryComplete)
    XCTAssertEqual(store.state.deliveryComplete?.orderId, orderId)
    XCTAssertEqual(store.state.deliveryComplete?.route, route)
  }

  func test_idScanEscalation_popsAllTheWayToShift() async {
    let orderId = UUID()
    let handoff = DeliveryHandoff(
      orderId: orderId,
      passed: false,
      verificationId: nil,
      scannedAt: nil
    )
    let store = TestStore(
      initialState: DriverRootFeature.State(
        screen: .idScan,
        activeRoute: ActiveRouteFeature.State(orderId: orderId),
        idScan: IDScanFeature.State(orderId: orderId, idScan: handoff)
      )
    ) {
      DriverRootFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
    }
    store.exhaustivity = .off

    await store.send(.idScan(.delegate(.escalatedReturnToDispensary(orderId: orderId))))
    XCTAssertEqual(store.state.screen, .shift)
    XCTAssertNil(store.state.idScan)
    XCTAssertNil(store.state.activeRoute)
  }

  func test_deliveryCompleteCompleted_returnsToShiftAndRefetchesEarnings() async {
    let orderId = UUID()
    let route = Self.activeRoute(orderId: orderId)
    let driver = Self.passedDriver()
    let store = TestStore(
      initialState: DriverRootFeature.State(
        screen: .deliveryComplete,
        driver: driver,
        shift: DriverShiftFeature.State(driver: driver),
        activeRoute: ActiveRouteFeature.State(orderId: orderId, route: route),
        idScan: IDScanFeature.State(
          orderId: orderId,
          idScan: DeliveryHandoff(orderId: orderId, passed: true, verificationId: "v", scannedAt: Date()),
          route: route
        ),
        deliveryComplete: DeliveryCompleteFeature.State(orderId: orderId, route: route)
      )
    ) {
      DriverRootFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
    }
    store.exhaustivity = .off

    await store.send(.deliveryComplete(.delegate(.completed(orderId: orderId, route: route))))
    XCTAssertEqual(store.state.screen, .shift)
    XCTAssertNil(store.state.deliveryComplete)
    XCTAssertNil(store.state.idScan)
    XCTAssertNil(store.state.activeRoute)
    // The `.send(.shift(.onAppear))` chained effect will be received and
    // run by the test store; we don't need to assert its internal
    // behavior here.
    await store.finish()
  }

  func test_deliveryCompleteRequiresIdScan_bouncesBackToIdScan() async {
    let orderId = UUID()
    let route = Self.activeRoute(orderId: orderId)
    let store = TestStore(
      initialState: DriverRootFeature.State(
        screen: .deliveryComplete,
        activeRoute: ActiveRouteFeature.State(orderId: orderId, route: route),
        idScan: IDScanFeature.State(
          orderId: orderId,
          idScan: DeliveryHandoff(orderId: orderId, passed: true, verificationId: "v", scannedAt: Date()),
          route: route
        ),
        deliveryComplete: DeliveryCompleteFeature.State(orderId: orderId, route: route)
      )
    ) {
      DriverRootFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
    }
    store.exhaustivity = .off

    await store.send(.deliveryComplete(.delegate(.requiresIdScan(orderId: orderId))))
    XCTAssertEqual(store.state.screen, .idScan)
    XCTAssertNil(store.state.deliveryComplete)
    XCTAssertNotNil(store.state.idScan, "ID-scan state survives the bounce so the driver can re-verify")
  }

  func test_signOutTapped_clearsActiveRouteAndIdScanAndDeliveryComplete() async {
    let orderId = UUID()
    let route = Self.activeRoute(orderId: orderId)
    let driver = Self.passedDriver()
    let store = TestStore(
      initialState: DriverRootFeature.State(
        screen: .deliveryComplete,
        signedInUser: Self.user(),
        driver: driver,
        shift: DriverShiftFeature.State(driver: driver),
        activeRoute: ActiveRouteFeature.State(orderId: orderId, route: route),
        idScan: IDScanFeature.State(
          orderId: orderId,
          idScan: DeliveryHandoff(orderId: orderId, passed: true, verificationId: "v", scannedAt: Date())
        ),
        deliveryComplete: DeliveryCompleteFeature.State(orderId: orderId, route: route)
      )
    ) {
      DriverRootFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
    }
    store.exhaustivity = .off

    await store.send(.signOutTapped)
    await store.finish()
    XCTAssertNil(store.state.activeRoute)
    XCTAssertNil(store.state.idScan)
    XCTAssertNil(store.state.deliveryComplete)
    XCTAssertEqual(store.state.screen, .auth)
  }

  // MARK: - Error box

  func test_errorBox_unwrapsEachUnderlyingErrorKind() {
    XCTAssertTrue(DriverBootstrapErrorBox(DriverAppAPIError.endpointNotYetAvailable).isEndpointNotYetAvailable)
    XCTAssertEqual(
      DriverBootstrapErrorBox(DriverAPIError.malformedPayload("Driver")).userFacingMessage(),
      "Couldn't read the response. We'll try again."
    )
    XCTAssertEqual(
      DriverBootstrapErrorBox(APIError.transport(URLError(.notConnectedToInternet))).userFacingMessage(),
      "Couldn't reach DankDash. Check your connection."
    )
    XCTAssertEqual(
      DriverBootstrapErrorBox(APIError.unauthorized).userFacingMessage(),
      "Sign in again to continue."
    )
    let envelope = ErrorEnvelope(error: .init(code: "INTERNAL", message: "boom"))
    XCTAssertEqual(
      DriverBootstrapErrorBox(APIError.server(status: 500, envelope: envelope)).userFacingMessage(),
      "boom"
    )
  }

  // MARK: - Fixtures

  static func disableDependencies(_ values: inout DependencyValues) {
    values.tokenStore = TokenStore(
      loadAccess: { nil },
      loadRefresh: { nil },
      persist: { _ in },
      clear: {}
    )
    values.driverAppAPIClient = .unimplemented
    values.backgroundLocationClient = .unimplemented
    values.batteryMonitorClient = .unimplemented
    values.driverShiftAPIClient = .unimplemented
    values.driverHeatmapAPIClient = .unimplemented
    values.driverSessionStoreClient = .unimplemented
    values.driverOrdersAPIClient = .unimplemented
    values.driverIDScanAPIClient = .unimplemented
    values.driverCashoutAPIClient = .unimplemented
    values.identityVerificationClient = .unimplemented
    values.directionsClient = .unimplemented
    values.hapticsClient = .noop
    values.continuousClock = ImmediateClock()
    values.date = .constant(Date(timeIntervalSince1970: 1_700_000_000))
  }

  nonisolated private static func offer(orderId: UUID) -> DispatchOffer {
    DispatchOffer(
      id: UUID(uuidString: "00000000-0000-0000-0000-0000000000f1")!,
      orderId: orderId,
      driverId: UUID(uuidString: "00000000-0000-0000-0000-0000000000d1")!,
      offeredAt: Date(timeIntervalSince1970: 1_700_000_000),
      expiresAt: Date(timeIntervalSince1970: 1_700_000_030),
      payoutEstimateCents: 900,
      distanceMiles: Decimal(string: "2.4")!,
      status: .offered,
      respondedAt: nil,
      declineReason: nil
    )
  }

  nonisolated private static func pendingOffers(_ offers: [DispatchOffer]) -> OfferSubscriptionClient {
    OfferSubscriptionClient(
      stream: { AsyncStream { $0.finish() } },
      fetchPending: { offers }
    )
  }

  nonisolated private static func activeRoute(orderId: UUID) -> ActiveRoute {
    let now = Date(timeIntervalSince1970: 1_700_000_000)
    let order = Order(
      id: orderId,
      shortCode: "ORD-0001",
      userId: UUID(uuidString: "00000000-0000-0000-0000-0000000000a1")!,
      dispensaryId: UUID(uuidString: "00000000-0000-0000-0000-00000000d101")!,
      deliveryAddressId: UUID(uuidString: "00000000-0000-0000-0000-000000000ad1")!,
      status: .arrivedAtDropoff,
      subtotalCents: 5_000,
      cannabisTaxCents: 500,
      salesTaxCents: 250,
      deliveryFeeCents: 599,
      driverTipCents: 0,
      discountCents: 0,
      totalCents: 6_349,
      items: [],
      placedAt: now,
      statusChangedAt: now,
      createdAt: now,
      updatedAt: now
    )
    return ActiveRoute(
      order: order,
      customer: DriverHandoffCustomer(firstName: "Sam", lastName: "J.", maskedPhone: "(555) 555-0123"),
      dispensary: DriverHandoffDispensary(
        id: order.dispensaryId,
        name: "Bloom Dispensary",
        addressLine1: "401 N 3rd St",
        addressLine2: nil,
        city: "Minneapolis",
        region: "MN",
        postalCode: "55401",
        location: Coordinate(latitude: 44.9836, longitude: -93.2697),
        phone: "+16125550100"
      ),
      dropoff: DriverHandoffAddress(
        line1: "1234 Hennepin Ave",
        line2: "Apt 4B",
        city: "Minneapolis",
        region: "MN",
        postalCode: "55403",
        location: Coordinate(latitude: 44.9778, longitude: -93.2766),
        instructions: nil
      ),
      idScan: DeliveryHandoff(
        orderId: orderId,
        passed: false,
        verificationId: nil,
        scannedAt: nil
      ),
      events: []
    )
  }

  nonisolated private static func passedDriver(
    backgroundCheckPassedAt: String? = "2024-01-15T12:00:00Z",
    currentStatus: DriverStatus = .offline,
    currentOrderId: UUID? = nil
  ) -> Driver {
    Driver(
      id: UUID(uuidString: "00000000-0000-0000-0000-0000000000d1")!,
      userId: UUID(uuidString: "00000000-0000-0000-0000-0000000000a1")!,
      vehicle: Vehicle(make: "Honda", model: "Civic", year: 2021, plate: "ABC123", color: "Blue"),
      insuranceDocKey: nil,
      insuranceExpiresAt: "2026-01-01",
      backgroundCheckPassedAt: backgroundCheckPassedAt,
      backgroundCheckProviderRef: backgroundCheckPassedAt == nil ? nil : "veriff-session-abc",
      currentStatus: currentStatus,
      lastStatusChangeAt: Date(timeIntervalSince1970: 1_700_000_000),
      currentLocation: nil,
      currentLocationUpdatedAt: nil,
      currentOrderId: currentOrderId,
      ratingAvg: Decimal(string: "4.9"),
      ratingCount: 32,
      totalDeliveries: 64,
      createdAt: Date(timeIntervalSince1970: 1_700_000_000),
      updatedAt: Date(timeIntervalSince1970: 1_700_000_000)
    )
  }

  /// Names of the regular files anywhere under `directory`.
  nonisolated private static func regularFiles(under directory: URL) -> [String] {
    let fileManager = FileManager.default
    guard let enumerator = fileManager.enumerator(at: directory, includingPropertiesForKeys: nil) else {
      return []
    }
    var names: [String] = []
    while let url = enumerator.nextObject() as? URL {
      var isDirectory: ObjCBool = false
      if fileManager.fileExists(atPath: url.path, isDirectory: &isDirectory), !isDirectory.boolValue {
        names.append(url.lastPathComponent)
      }
    }
    return names
  }

  nonisolated private static func user() -> UserSummaryDTO {
    UserSummaryDTO(
      id: "00000000-0000-0000-0000-0000000000a1",
      email: "driver@dankdash.com",
      phone: nil,
      firstName: "Test",
      lastName: "Driver",
      role: "driver",
      status: "active",
      kycVerified: true,
      mfaEnabled: false,
      createdAt: "2024-01-15T12:00:00Z"
    )
  }

  nonisolated private static func tokens() -> TokenPairDTO {
    TokenPairDTO(
      accessToken: "access",
      refreshToken: "refresh",
      accessTokenExpiresAt: "2026-01-15T12:00:00Z",
      refreshTokenExpiresAt: "2026-04-15T12:00:00Z"
    )
  }
}

/// Test-only token storage so sign-out can both flush and assert that
/// the clear closure was called. Mirrors the in-memory pattern from
/// ``TokenStore.inMemory`` but exposes the clear count for tests.
private actor TokenStorage {
  var access: String? = "access"
  var refresh: String? = "refresh"
  var clearedCount: Int = 0

  func clear() {
    access = nil
    refresh = nil
    clearedCount += 1
  }
}

private actor DisconnectRecorder {
  var count = 0

  func record() {
    count += 1
  }
}
