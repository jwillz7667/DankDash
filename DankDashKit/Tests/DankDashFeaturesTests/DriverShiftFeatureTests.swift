import XCTest
import Foundation
import ComposableArchitecture
import DankDashDomain
import DankDashNetwork
import DankDashStorage
@testable import DankDashFeatures

@MainActor
final class DriverShiftFeatureTests: XCTestCase {

  // MARK: - onAppear

  func test_onAppear_loadsDriverEarningsSnapshotAndAuth() async {
    let driver = Self.passedDriver()
    let earnings = Self.todayEarnings()
    let snapshot = Self.activeSnapshot()
    let store = TestStore(initialState: DriverShiftFeature.State()) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      $0.driverAppAPIClient = DriverAppAPIClient(
        getMe: { driver },
        getCurrentRoute: { throw DriverAPIError.unimplemented("getCurrentRoute") },
        getEarnings: { _ in earnings },
        getShifts: { throw DriverAPIError.unimplemented("getShifts") }
      )
      $0.backgroundLocationClient = .test(status: .authorizedAlways)
      $0.driverSessionStoreClient = DriverSessionStoreClient(
        read: { snapshot },
        write: { _ in },
        updateHeartbeat: { _, _, _ in },
        clear: {}
      )
      $0.batteryMonitorClient = .test(
        initial: BatterySnapshot(level: 0.85, state: .unplugged, isLowPowerModeEnabled: false)
      )
    }
    // `.merge` over five concurrent effects yields actions in scheduling
    // order, not necessarily definition order — switch to non-exhaustive
    // and assert the final state instead of the action sequence.
    store.exhaustivity = .off

    await store.send(.onAppear)
    await store.skipReceivedActions()

    XCTAssertEqual(store.state.driver, driver)
    XCTAssertEqual(store.state.earningsToday, earnings)
    XCTAssertEqual(store.state.locationAuth, .authorizedAlways)
    XCTAssertEqual(
      store.state.batterySnapshot,
      BatterySnapshot(level: 0.85, state: .unplugged, isLowPowerModeEnabled: false)
    )
    // session-store snapshot resurrected an activeShift but the server
    // says offline — the reducer tears the optimistic state back down
    XCTAssertNil(store.state.activeShift)
    XCTAssertFalse(store.state.isLoadingDriver)
    XCTAssertFalse(store.state.isLoadingEarnings)
    await store.finish()
  }

  func test_onAppear_endpointNotYetAvailable_suppressesBanner() async {
    let store = TestStore(initialState: DriverShiftFeature.State()) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      $0.driverAppAPIClient = DriverAppAPIClient(
        getMe: { throw DriverAppAPIError.endpointNotYetAvailable },
        getCurrentRoute: { throw DriverAPIError.unimplemented("getCurrentRoute") },
        getEarnings: { _ in throw DriverAppAPIError.endpointNotYetAvailable },
        getShifts: { throw DriverAPIError.unimplemented("getShifts") }
      )
    }
    store.exhaustivity = .off

    await store.send(.onAppear)
    await store.skipReceivedActions()

    XCTAssertNil(store.state.errorBanner, "endpointNotYetAvailable suppresses the banner")
    XCTAssertFalse(store.state.isLoadingDriver)
    XCTAssertFalse(store.state.isLoadingEarnings)
    await store.finish()
  }

  // MARK: - Toggle online — rationale + authorization

  func test_toggleOnline_notDetermined_showsRationale() async {
    let store = TestStore(
      initialState: DriverShiftFeature.State(locationAuth: .notDetermined)
    ) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
    }
    await store.send(.toggleOnlineTapped) {
      $0.isShowingLocationRationale = true
    }
  }

  func test_toggleOnline_denied_surfacesSettingsBanner() async {
    let store = TestStore(
      initialState: DriverShiftFeature.State(locationAuth: .denied)
    ) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
    }
    await store.send(.toggleOnlineTapped) {
      $0.errorBanner = "Location access is required to go online. Enable it in Settings."
    }
  }

  func test_rationaleAllowTapped_requestsAuthAndStartsShift() async {
    let shift = Self.openShift()
    let driver = Self.passedDriver()
    let store = TestStore(
      initialState: DriverShiftFeature.State(
        driver: driver,
        currentCoordinate: Coordinate(latitude: 44.9778, longitude: -93.2650),
        locationAuth: .notDetermined,
        isShowingLocationRationale: true
      )
    ) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      $0.backgroundLocationClient = .test(status: .authorizedAlways)
      $0.driverShiftAPIClient = DriverShiftAPIClient(
        startShift: { _ in shift },
        endShift: { _ in throw DriverAPIError.unimplemented("endShift") },
        updateStatus: { _ in throw DriverAPIError.unimplemented("updateStatus") }
      )
      $0.driverSessionStoreClient = DriverSessionStoreClient(
        read: { nil },
        write: { _ in },
        updateHeartbeat: { _, _, _ in },
        clear: {}
      )
      $0.continuousClock = TestClock()
      $0.date = .constant(Date(timeIntervalSince1970: 1_700_000_000))
    }
    // After shiftStarted the reducer fans out side effects (location
    // stream + heatmap timer + heartbeat timer); we test only that the
    // state lands correctly and skip the in-flight long-running ones.
    store.exhaustivity = .off

    // The rationale sheet stays up through the system prompt and is
    // dismissed when the result lands (in authorizationRequestCompleted),
    // so this action makes no synchronous state change.
    await store.send(.locationRationaleAllowTapped)
    await store.skipReceivedActions()

    XCTAssertEqual(store.state.locationAuth, .authorizedAlways)
    XCTAssertFalse(store.state.isShowingLocationRationale)
    XCTAssertEqual(store.state.activeShift, shift)
    XCTAssertEqual(store.state.driver?.currentStatus, .online)
    XCTAssertFalse(store.state.isPerformingShiftTransition)
    XCTAssertNil(store.state.errorBanner)

    await store.skipInFlightEffects()
  }

  func test_rationaleDismissed_clearsFlag() async {
    let store = TestStore(
      initialState: DriverShiftFeature.State(isShowingLocationRationale: true)
    ) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
    }
    await store.send(.locationRationaleDismissed) {
      $0.isShowingLocationRationale = false
    }
  }

  func test_rationaleAllow_whenInUseGrant_startsShift() async {
    // iOS only ever grants While-Using on the first prompt, so a new driver
    // must still be able to go online with it — blocking on Always here is
    // exactly the bug that stranded drivers.
    let shift = Self.openShift()
    let driver = Self.passedDriver()
    let store = TestStore(
      initialState: DriverShiftFeature.State(
        driver: driver,
        currentCoordinate: Coordinate(latitude: 44.9778, longitude: -93.2650),
        locationAuth: .notDetermined,
        isShowingLocationRationale: true
      )
    ) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      $0.backgroundLocationClient = .test(status: .authorizedWhenInUse)
      $0.driverShiftAPIClient = DriverShiftAPIClient(
        startShift: { _ in shift },
        endShift: { _ in throw DriverAPIError.unimplemented("endShift") },
        updateStatus: { _ in throw DriverAPIError.unimplemented("updateStatus") }
      )
      $0.driverSessionStoreClient = DriverSessionStoreClient(
        read: { nil },
        write: { _ in },
        updateHeartbeat: { _, _, _ in },
        clear: {}
      )
      $0.continuousClock = TestClock()
      $0.date = .constant(Date(timeIntervalSince1970: 1_700_000_000))
    }
    store.exhaustivity = .off

    await store.send(.locationRationaleAllowTapped)
    await store.skipReceivedActions()

    XCTAssertEqual(store.state.locationAuth, .authorizedWhenInUse)
    XCTAssertFalse(store.state.isShowingLocationRationale)
    XCTAssertEqual(store.state.activeShift, shift, "While-Using is enough to go online")
    XCTAssertEqual(store.state.driver?.currentStatus, .online)
    XCTAssertNil(store.state.errorBanner)

    await store.skipInFlightEffects()
  }

  func test_toggleOnline_whenInUseAlready_startsShiftWithoutRationale() async {
    // A returning driver who previously granted While-Using should go
    // straight online — no rationale re-prompt.
    let shift = Self.openShift()
    let driver = Self.passedDriver()
    let store = TestStore(
      initialState: DriverShiftFeature.State(
        driver: driver,
        currentCoordinate: Coordinate(latitude: 44.9778, longitude: -93.2650),
        locationAuth: .authorizedWhenInUse
      )
    ) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      $0.backgroundLocationClient = .test(status: .authorizedWhenInUse)
      $0.driverShiftAPIClient = DriverShiftAPIClient(
        startShift: { _ in shift },
        endShift: { _ in throw DriverAPIError.unimplemented("endShift") },
        updateStatus: { _ in throw DriverAPIError.unimplemented("updateStatus") }
      )
      $0.driverSessionStoreClient = DriverSessionStoreClient(
        read: { nil },
        write: { _ in },
        updateHeartbeat: { _, _, _ in },
        clear: {}
      )
      $0.continuousClock = TestClock()
      $0.date = .constant(Date(timeIntervalSince1970: 1_700_000_000))
    }
    store.exhaustivity = .off

    await store.send(.toggleOnlineTapped)
    await store.skipReceivedActions()

    XCTAssertFalse(store.state.isShowingLocationRationale, "already-authorized driver skips the rationale")
    XCTAssertEqual(store.state.activeShift, shift)
    XCTAssertEqual(store.state.driver?.currentStatus, .online)

    await store.skipInFlightEffects()
  }

  // MARK: - Toggle offline (already online)

  func test_toggleOffline_endsShiftAndClearsState() async {
    let shift = Self.openShift()
    let endedShift = DriverShift(
      id: shift.id,
      driverId: shift.driverId,
      startedAt: shift.startedAt,
      endedAt: Date(timeIntervalSince1970: 1_700_003_600),
      startingLocation: shift.startingLocation,
      endingLocation: Coordinate(latitude: 44.97, longitude: -93.26),
      totalMiles: Decimal(string: "12.4"),
      totalDeliveries: 2,
      totalEarningsCents: 4_250
    )
    let earnings = Self.todayEarnings()
    let store = TestStore(
      initialState: DriverShiftFeature.State(
        driver: Self.passedDriver(currentStatus: .online),
        activeShift: shift,
        earningsToday: earnings,
        currentCoordinate: Coordinate(latitude: 44.97, longitude: -93.26),
        locationAuth: .authorizedAlways
      )
    ) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      $0.driverShiftAPIClient = DriverShiftAPIClient(
        startShift: { _ in throw DriverAPIError.unimplemented("startShift") },
        endShift: { _ in endedShift },
        updateStatus: { _ in throw DriverAPIError.unimplemented("updateStatus") }
      )
      $0.driverSessionStoreClient = DriverSessionStoreClient(
        read: { nil },
        write: { _ in },
        updateHeartbeat: { _, _, _ in },
        clear: {}
      )
      $0.date = .constant(Date(timeIntervalSince1970: 1_700_003_600))
    }

    await store.send(.toggleOnlineTapped) {
      $0.isPerformingShiftTransition = true
    }
    await store.receive(\.shiftEnded.success) {
      $0.isPerformingShiftTransition = false
      $0.activeShift = nil
      $0.heatmap = []
      $0.locationMode = .standard(accuracy: .balanced)
      $0.earningsToday = DriverEarnings(
        period: earnings.period,
        since: earnings.since,
        until: earnings.until,
        tipsCents: earnings.tipsCents,
        deliveryFeesCents: earnings.deliveryFeesCents,
        deliveriesCount: earnings.deliveriesCount + 2,
        totalCents: earnings.totalCents + 4_250
      )
      $0.driver = Self.passedDriver(
        currentStatus: .offline,
        lastStatusChangeAt: Date(timeIntervalSince1970: 1_700_003_600)
      )
    }
  }

  func test_toggleOffline_endShiftFailure_restartsSideEffects() async {
    let shift = Self.openShift()
    let store = TestStore(
      initialState: DriverShiftFeature.State(
        driver: Self.passedDriver(currentStatus: .online),
        activeShift: shift,
        currentCoordinate: Coordinate(latitude: 44.97, longitude: -93.26),
        locationAuth: .authorizedAlways
      )
    ) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      $0.driverShiftAPIClient = DriverShiftAPIClient(
        startShift: { _ in throw DriverAPIError.unimplemented("startShift") },
        endShift: { _ in throw DriverAPIError.unimplemented("endShift") },
        updateStatus: { _ in throw DriverAPIError.unimplemented("updateStatus") }
      )
      $0.continuousClock = TestClock()
    }
    store.exhaustivity = .off

    await store.send(.toggleOnlineTapped) {
      $0.isPerformingShiftTransition = true
    }
    await store.skipReceivedActions()

    XCTAssertFalse(store.state.isPerformingShiftTransition)
    XCTAssertNotNil(store.state.activeShift, "shift stays open until endShift returns success")
    XCTAssertEqual(store.state.errorBanner, "This is not available yet.")
    await store.skipInFlightEffects()
  }

  // MARK: - Location samples

  func test_locationReceived_updatesCurrentCoordinate() async {
    let received = Coordinate(latitude: 44.95, longitude: -93.10)
    let store = TestStore(initialState: DriverShiftFeature.State()) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
    }
    await store.send(.locationReceived(received)) {
      $0.currentCoordinate = received
    }
  }

  // MARK: - Online-idle location publishing

  func test_locationReceived_online_publishesIdleLocationAndRecordsThrottle() async {
    let base = Date(timeIntervalSince1970: 1_700_000_000)
    let coord = Coordinate(latitude: 44.98, longitude: -93.27)
    let published = Locker<[Coordinate]>(value: [])
    let store = TestStore(
      initialState: DriverShiftFeature.State(
        driver: Self.passedDriver(currentStatus: .online),
        activeShift: Self.openShift()
      )
    ) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      $0.driverRealtimeClient = Self.capturingRealtime(published: published)
      $0.driverSessionStoreClient = Self.noopSessionStore()
      $0.date = .constant(base)
    }

    await store.send(.locationReceived(coord)) {
      $0.currentCoordinate = coord
      $0.lastPublishedIdleLocation = coord
      $0.lastIdlePublishAt = base
    }
    await store.finish()
    let publishedCoords = await published.value
    XCTAssertEqual(publishedCoords, [coord], "first idle fix of the shift publishes immediately")
  }

  func test_locationReceived_online_withinThrottleWindow_doesNotPublish() async {
    let base = Date(timeIntervalSince1970: 1_700_000_000)
    let lastCoord = Coordinate(latitude: 44.98, longitude: -93.27)
    // ~33m north-east of the last published point — under the 150m gate.
    let nearCoord = Coordinate(latitude: 44.9803, longitude: -93.2698)
    let published = Locker<[Coordinate]>(value: [])
    var initial = DriverShiftFeature.State(
      driver: Self.passedDriver(currentStatus: .online),
      activeShift: Self.openShift()
    )
    initial.lastPublishedIdleLocation = lastCoord
    initial.lastIdlePublishAt = base.addingTimeInterval(-5) // 5s ago — inside 30s
    let store = TestStore(initialState: initial) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      $0.driverRealtimeClient = Self.capturingRealtime(published: published)
      $0.driverSessionStoreClient = Self.noopSessionStore()
      $0.date = .constant(base)
    }

    await store.send(.locationReceived(nearCoord)) {
      $0.currentCoordinate = nearCoord
    }
    await store.finish()
    let publishedCoords = await published.value
    XCTAssertEqual(publishedCoords, [], "a near fix inside the 30s window must not publish")
  }

  func test_locationReceived_online_movedBeyondDistanceGate_publishes() async {
    let base = Date(timeIntervalSince1970: 1_700_000_000)
    let lastCoord = Coordinate(latitude: 44.98, longitude: -93.27)
    // ~222m north — clears the 150m gate even inside the 30s window.
    let farCoord = Coordinate(latitude: 44.982, longitude: -93.27)
    let published = Locker<[Coordinate]>(value: [])
    var initial = DriverShiftFeature.State(
      driver: Self.passedDriver(currentStatus: .online),
      activeShift: Self.openShift()
    )
    initial.lastPublishedIdleLocation = lastCoord
    initial.lastIdlePublishAt = base.addingTimeInterval(-5)
    let store = TestStore(initialState: initial) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      $0.driverRealtimeClient = Self.capturingRealtime(published: published)
      $0.driverSessionStoreClient = Self.noopSessionStore()
      $0.date = .constant(base)
    }

    await store.send(.locationReceived(farCoord)) {
      $0.currentCoordinate = farCoord
      $0.lastPublishedIdleLocation = farCoord
      $0.lastIdlePublishAt = base
    }
    await store.finish()
    let publishedCoords = await published.value
    XCTAssertEqual(publishedCoords, [farCoord], "≥150m of movement publishes despite the time window")
  }

  func test_locationReceived_online_intervalElapsed_publishesEvenIfStationary() async {
    let base = Date(timeIntervalSince1970: 1_700_000_000)
    let lastCoord = Coordinate(latitude: 44.98, longitude: -93.27)
    // Same neighborhood (~33m) but 40s later — the interval gate fires.
    let nearCoord = Coordinate(latitude: 44.9803, longitude: -93.2698)
    let published = Locker<[Coordinate]>(value: [])
    var initial = DriverShiftFeature.State(
      driver: Self.passedDriver(currentStatus: .online),
      activeShift: Self.openShift()
    )
    initial.lastPublishedIdleLocation = lastCoord
    initial.lastIdlePublishAt = base.addingTimeInterval(-40) // 40s ago — past 30s
    let store = TestStore(initialState: initial) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      $0.driverRealtimeClient = Self.capturingRealtime(published: published)
      $0.driverSessionStoreClient = Self.noopSessionStore()
      $0.date = .constant(base)
    }

    await store.send(.locationReceived(nearCoord)) {
      $0.currentCoordinate = nearCoord
      $0.lastPublishedIdleLocation = nearCoord
      $0.lastIdlePublishAt = base
    }
    await store.finish()
    let publishedCoords = await published.value
    XCTAssertEqual(publishedCoords, [nearCoord], "≥30s since last publish fires even when stationary")
  }

  func test_locationReceived_duringActiveDelivery_doesNotPublish() async {
    // ActiveRouteFeature owns the ≤1Hz publish while a delivery is live —
    // the shift home must stay silent to avoid double-streaming the socket.
    let base = Date(timeIntervalSince1970: 1_700_000_000)
    let orderId = UUID(uuidString: "00000000-0000-0000-0000-0000000000e9")!
    let coord = Coordinate(latitude: 44.98, longitude: -93.27)
    let published = Locker<[Coordinate]>(value: [])
    let store = TestStore(
      initialState: DriverShiftFeature.State(
        driver: Self.passedDriver(currentStatus: .enRoutePickup, currentOrderId: orderId),
        activeShift: Self.openShift()
      )
    ) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      $0.driverRealtimeClient = Self.capturingRealtime(published: published)
      $0.driverSessionStoreClient = Self.noopSessionStore()
      $0.date = .constant(base)
    }

    await store.send(.locationReceived(coord)) {
      $0.currentCoordinate = coord
    }
    await store.finish()
    let publishedCoords = await published.value
    XCTAssertEqual(publishedCoords, [], "no idle publish while on an active delivery")
  }

  func test_locationReceived_offline_doesNotPublish() async {
    let base = Date(timeIntervalSince1970: 1_700_000_000)
    let coord = Coordinate(latitude: 44.98, longitude: -93.27)
    let published = Locker<[Coordinate]>(value: [])
    let store = TestStore(initialState: DriverShiftFeature.State()) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      $0.driverRealtimeClient = Self.capturingRealtime(published: published)
      $0.driverSessionStoreClient = Self.noopSessionStore()
      $0.date = .constant(base)
    }

    await store.send(.locationReceived(coord)) {
      $0.currentCoordinate = coord
    }
    await store.finish()
    let publishedCoords = await published.value
    XCTAssertEqual(publishedCoords, [], "an off-shift fix never leaves the device")
  }

  /// M-22: a fix that lands after going offline (or after sign-out reset
  /// the shift) must not write the driver's coordinates to disk.
  func test_locationReceived_offline_doesNotPersistCoordinates() async {
    let coord = Coordinate(latitude: 44.98, longitude: -93.27)
    let heartbeats = LockIsolated<[Double]>([])
    let store = TestStore(initialState: DriverShiftFeature.State()) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      $0.driverSessionStoreClient = DriverSessionStoreClient(
        read: { nil },
        write: { _ in },
        updateHeartbeat: { lat, _, _ in heartbeats.withValue { $0.append(lat ?? 0) } },
        clear: {}
      )
    }

    await store.send(.locationReceived(coord)) {
      $0.currentCoordinate = coord
    }
    await store.finish()
    let written = heartbeats.value
    XCTAssertEqual(written, [], "no lat/lng persistence while offline")
  }

  func test_locationReceived_online_persistsHeartbeat() async {
    let coord = Coordinate(latitude: 44.98, longitude: -93.27)
    let heartbeats = LockIsolated<[Double]>([])
    var initial = DriverShiftFeature.State(
      driver: Self.passedDriver(currentStatus: .online),
      activeShift: Self.openShift()
    )
    initial.lastPublishedIdleLocation = coord
    initial.lastIdlePublishAt = Date(timeIntervalSince1970: 1_700_000_000)
    let store = TestStore(initialState: initial) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      $0.driverSessionStoreClient = DriverSessionStoreClient(
        read: { nil },
        write: { _ in },
        updateHeartbeat: { lat, _, _ in heartbeats.withValue { $0.append(lat ?? 0) } },
        clear: {}
      )
      $0.date = .constant(Date(timeIntervalSince1970: 1_700_000_001))
    }

    await store.send(.locationReceived(coord)) {
      $0.currentCoordinate = coord
    }
    await store.finish()
    let written = heartbeats.value
    XCTAssertEqual(written, [44.98])
  }

  func test_toggleOffline_disconnectsRealtimeSocket() async {
    let base = Date(timeIntervalSince1970: 1_700_003_600)
    let disconnects = Locker<Int>(value: 0)
    let store = TestStore(
      initialState: DriverShiftFeature.State(
        driver: Self.passedDriver(currentStatus: .online),
        activeShift: Self.openShift(),
        currentCoordinate: Coordinate(latitude: 44.97, longitude: -93.26),
        locationAuth: .authorizedAlways
      )
    ) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      $0.driverRealtimeClient = Self.capturingRealtime(disconnects: disconnects)
      $0.backgroundLocationClient = BackgroundLocationClient(
        authorizationStatus: { .authorizedAlways },
        requestAlwaysAuthorization: { .authorizedAlways },
        beginUpdates: { _ in },
        endUpdates: { },
        setUpdateMode: { _ in },
        locationUpdates: { AsyncStream { $0.finish() } }
      )
      $0.driverShiftAPIClient = DriverShiftAPIClient(
        startShift: { _ in throw DriverAPIError.unimplemented("startShift") },
        endShift: { _ in Self.openShift() },
        updateStatus: { _ in throw DriverAPIError.unimplemented("updateStatus") }
      )
      $0.driverSessionStoreClient = Self.noopSessionStore()
      $0.date = .constant(base)
    }
    store.exhaustivity = .off

    await store.send(.toggleOnlineTapped)
    await store.skipReceivedActions()

    let disconnectCount = await disconnects.value
    XCTAssertEqual(disconnectCount, 1, "ending a shift tears down the /driver socket")
  }

  // MARK: - Battery-aware mode switch

  /// iOS track finding L6 (not audit L-6): significant-change monitoring delivers nothing under While-Using
  /// authorization, so a low battery keeps standard updates and warns.
  func test_batterySnapshot_lowLevel_whenInUse_keepsStandardAndWarns() async {
    let lowBattery = BatterySnapshot(level: 0.15, state: .unplugged, isLowPowerModeEnabled: false)
    let setModes = LockIsolated<[LocationUpdateMode]>([])
    let store = TestStore(
      initialState: DriverShiftFeature.State(
        driver: Self.passedDriver(currentStatus: .online),
        activeShift: Self.openShift(),
        locationAuth: .authorizedWhenInUse,
        locationMode: .standard(accuracy: .balanced)
      )
    ) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      $0.backgroundLocationClient.setUpdateMode = { mode in setModes.withValue { $0.append(mode) } }
    }

    await store.send(.batterySnapshotChanged(lowBattery)) {
      $0.batterySnapshot = lowBattery
      $0.errorBanner = DriverShiftFeature.batterySaverNeedsAlwaysMessage
    }
    await store.finish()
    XCTAssertEqual(setModes.value, [], "standard updates stay on; no switch to significant-change")

    // A further low-battery tick does not re-raise the banner.
    await store.send(.errorBannerDismissed) { $0.errorBanner = nil }
    let lower = BatterySnapshot(level: 0.10, state: .unplugged, isLowPowerModeEnabled: false)
    await store.send(.batterySnapshotChanged(lower)) { $0.batterySnapshot = lower }
  }

  func test_batterySnapshot_lowLevel_flipsToSignificantChange() async {
    let lowBattery = BatterySnapshot(level: 0.15, state: .unplugged, isLowPowerModeEnabled: false)
    let setModes = Locker<[LocationUpdateMode]>(value: [])
    let store = TestStore(
      initialState: DriverShiftFeature.State(
        driver: Self.passedDriver(currentStatus: .online),
        activeShift: Self.openShift(),
        locationAuth: .authorizedAlways,
        locationMode: .standard(accuracy: .balanced)
      )
    ) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      $0.backgroundLocationClient = BackgroundLocationClient(
        authorizationStatus: { .authorizedAlways },
        requestAlwaysAuthorization: { .authorizedAlways },
        beginUpdates: { _ in },
        endUpdates: { },
        setUpdateMode: { mode in await setModes.append(mode) },
        locationUpdates: { AsyncStream { $0.finish() } }
      )
    }

    await store.send(.batterySnapshotChanged(lowBattery)) {
      $0.batterySnapshot = lowBattery
      $0.locationMode = .significantChange
    }
    await store.finish()
    let captured = await setModes.value
    XCTAssertEqual(captured, [.significantChange])
  }

  func test_batterySnapshot_healthy_keepsStandard() async {
    let healthy = BatterySnapshot(level: 0.85, state: .unplugged, isLowPowerModeEnabled: false)
    let setModes = Locker<[LocationUpdateMode]>(value: [])
    let store = TestStore(
      initialState: DriverShiftFeature.State(
        locationMode: .standard(accuracy: .balanced)
      )
    ) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      $0.backgroundLocationClient = BackgroundLocationClient(
        authorizationStatus: { .authorizedAlways },
        requestAlwaysAuthorization: { .authorizedAlways },
        beginUpdates: { _ in },
        endUpdates: { },
        setUpdateMode: { mode in await setModes.append(mode) },
        locationUpdates: { AsyncStream { $0.finish() } }
      )
    }

    await store.send(.batterySnapshotChanged(healthy)) {
      $0.batterySnapshot = healthy
    }
    await store.finish()
    let captured = await setModes.value
    XCTAssertEqual(captured, [], "healthy battery with mode already .standard should not push a new mode")
  }

  /// The mode used to be re-picked only on a battery change. Dropping
  /// Always to While-Using in Settings while the battery saver ran left
  /// the driver on significant-change monitoring, which delivers nothing
  /// under While-Using: fixes stopped for the rest of the shift.
  func test_authorizationProbe_alwaysDowngradedWhileThrottled_returnsToStandardAndWarns() async {
    let lowBattery = BatterySnapshot(level: 0.15, state: .unplugged, isLowPowerModeEnabled: false)
    let setModes = LockIsolated<[LocationUpdateMode]>([])
    let store = TestStore(
      initialState: DriverShiftFeature.State(
        driver: Self.passedDriver(currentStatus: .online),
        activeShift: Self.openShift(),
        locationAuth: .authorizedAlways,
        batterySnapshot: lowBattery,
        locationMode: .significantChange
      )
    ) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      $0.backgroundLocationClient.setUpdateMode = { mode in setModes.withValue { $0.append(mode) } }
    }

    await store.send(.authorizationProbeCompleted(.authorizedWhenInUse)) {
      $0.locationAuth = .authorizedWhenInUse
      $0.locationMode = .standard(accuracy: .balanced)
      $0.errorBanner = DriverShiftFeature.batterySaverNeedsAlwaysMessage
    }
    await store.finish()
    XCTAssertEqual(setModes.value, [.standard(accuracy: .balanced)])
  }

  func test_authorizationProbe_alwaysGrantedWhileLow_engagesBatterySaver() async {
    let lowBattery = BatterySnapshot(level: 0.15, state: .unplugged, isLowPowerModeEnabled: false)
    let setModes = LockIsolated<[LocationUpdateMode]>([])
    let store = TestStore(
      initialState: DriverShiftFeature.State(
        driver: Self.passedDriver(currentStatus: .online),
        activeShift: Self.openShift(),
        locationAuth: .authorizedWhenInUse,
        batterySnapshot: lowBattery,
        locationMode: .standard(accuracy: .balanced)
      )
    ) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      $0.backgroundLocationClient.setUpdateMode = { mode in setModes.withValue { $0.append(mode) } }
    }

    await store.send(.authorizationProbeCompleted(.authorizedAlways)) {
      $0.locationAuth = .authorizedAlways
      $0.locationMode = .significantChange
    }
    await store.finish()
    XCTAssertEqual(setModes.value, [.significantChange])
  }

  /// A late authorization result while already on shift re-picks the mode
  /// and never starts a second shift.
  func test_authorizationRequestCompleted_whileOnline_reconcilesModeWithoutStartingShift() async {
    let lowBattery = BatterySnapshot(level: 0.15, state: .unplugged, isLowPowerModeEnabled: false)
    let setModes = LockIsolated<[LocationUpdateMode]>([])
    let store = TestStore(
      initialState: DriverShiftFeature.State(
        driver: Self.passedDriver(currentStatus: .online),
        activeShift: Self.openShift(),
        locationAuth: .authorizedWhenInUse,
        batterySnapshot: lowBattery,
        locationMode: .standard(accuracy: .balanced)
      )
    ) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      $0.backgroundLocationClient.setUpdateMode = { mode in setModes.withValue { $0.append(mode) } }
    }

    await store.send(.authorizationRequestCompleted(.authorizedAlways)) {
      $0.locationAuth = .authorizedAlways
      $0.locationMode = .significantChange
    }
    await store.finish()
    XCTAssertEqual(setModes.value, [.significantChange])
  }

  // MARK: - Heatmap ticks

  func test_heatmapTick_success_populatesCells() async {
    let cells = [
      DemandHeatmapCell(
        cellId: "h1",
        polygon: [Coordinate(latitude: 44.97, longitude: -93.26)],
        demandScore: Decimal(string: "0.75")!
      )
    ]
    let store = TestStore(
      initialState: DriverShiftFeature.State(
        currentCoordinate: Coordinate(latitude: 44.97, longitude: -93.26)
      )
    ) {
      DriverShiftFeature(isDemandHeatmapEnabled: true)
    } withDependencies: {
      Self.disableDependencies(&$0)
      $0.driverHeatmapAPIClient = DriverHeatmapAPIClient(
        getHeatmap: { _, _ in cells }
      )
    }

    await store.send(.heatmapTick)
    await store.receive(\.heatmapLoaded.success) {
      $0.heatmap = cells
    }
  }

  func test_heatmapTick_endpointMissing_silentNoBanner() async {
    let store = TestStore(
      initialState: DriverShiftFeature.State(
        heatmap: [
          DemandHeatmapCell(
            cellId: "stale",
            polygon: [Coordinate(latitude: 44.97, longitude: -93.26)],
            demandScore: Decimal(string: "0.1")!
          )
        ],
        currentCoordinate: Coordinate(latitude: 44.97, longitude: -93.26)
      )
    ) {
      DriverShiftFeature(isDemandHeatmapEnabled: true)
    } withDependencies: {
      Self.disableDependencies(&$0)
      // The convenience overload wraps the closure; throwing an APIError
      // 404 simulates the "endpoint not yet built" path the live binding
      // collapses to empty cells. Here we go through the throwing path
      // directly so the reducer's ShiftErrorBox sees `.transport`/`.other`
      // — and asserts the no-banner contract.
      $0.driverHeatmapAPIClient = DriverHeatmapAPIClient(
        getHeatmap: { _, _ in throw DriverAPIError.unimplemented("getHeatmap") }
      )
    }

    await store.send(.heatmapTick)
    await store.receive(\.heatmapLoaded.failure) {
      $0.heatmap = []
    }
    XCTAssertNil(store.state.errorBanner, "heatmap failures stay silent — they're a read-side overlay")
  }

  func test_heatmapTick_noCoordinate_isNoOp() async {
    let store = TestStore(initialState: DriverShiftFeature.State()) {
      DriverShiftFeature(isDemandHeatmapEnabled: true)
    } withDependencies: {
      Self.disableDependencies(&$0)
    }
    await store.send(.heatmapTick)
  }

  /// I-2: the backend has no heatmap route, so the overlay is off by
  /// default and a tick never reaches the network.
  func test_heatmapTick_flagOffByDefault_neverCallsAPI() async {
    let calls = LockIsolated(0)
    let store = TestStore(
      initialState: DriverShiftFeature.State(
        currentCoordinate: Coordinate(latitude: 44.97, longitude: -93.26)
      )
    ) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      $0.driverHeatmapAPIClient = DriverHeatmapAPIClient(
        getHeatmap: { _, _ in
          calls.withValue { $0 += 1 }
          return []
        }
      )
    }
    await store.send(.heatmapTick)
    XCTAssertEqual(calls.value, 0)
    XCTAssertFalse(DriverShiftFeature().isDemandHeatmapEnabled)
  }

  // MARK: - Heartbeat tick

  func test_heartbeatTick_updatesSessionStoreAndStatus() async {
    let updates = Locker<[HeartbeatRecord]>(value: [])
    let statuses = Locker<[SelfSettableDriverStatus]>(value: [])
    let coord = Coordinate(latitude: 44.97, longitude: -93.26)
    let store = TestStore(
      initialState: DriverShiftFeature.State(
        driver: Self.passedDriver(currentStatus: .online),
        activeShift: Self.openShift(),
        currentCoordinate: coord
      )
    ) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      $0.driverShiftAPIClient = DriverShiftAPIClient(
        startShift: { _ in throw DriverAPIError.unimplemented("startShift") },
        endShift: { _ in throw DriverAPIError.unimplemented("endShift") },
        updateStatus: { status in
          await statuses.append(status)
          return Self.passedDriver(currentStatus: .online)
        }
      )
      $0.driverSessionStoreClient = DriverSessionStoreClient(
        read: { nil },
        write: { _ in },
        updateHeartbeat: { lat, lng, at in
          await updates.append(HeartbeatRecord(lat: lat, lng: lng, at: at))
        },
        clear: {}
      )
      $0.date = .constant(Date(timeIntervalSince1970: 1_700_000_000))
    }

    await store.send(.heartbeatTick)
    await store.finish()
    let recordedUpdates = await updates.value
    let recordedStatuses = await statuses.value
    XCTAssertEqual(recordedUpdates.count, 1)
    XCTAssertEqual(recordedUpdates.first?.lat, 44.97)
    XCTAssertEqual(recordedUpdates.first?.lng, -93.26)
    XCTAssertEqual(recordedUpdates.first?.at, Date(timeIntervalSince1970: 1_700_000_000))
    XCTAssertEqual(recordedStatuses, [.online])
  }

  func test_heartbeatTick_offline_isNoOp() async {
    let store = TestStore(initialState: DriverShiftFeature.State()) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
    }
    await store.send(.heartbeatTick)
  }

  func test_heartbeatTick_onBreak_reassertsOnBreakNotOnline() async {
    // Regression: the heartbeat used to force `.online` every 90s, which
    // silently un-paused an on-break / unavailable driver. It must
    // re-assert the driver's CURRENT self-set status instead.
    let statuses = Locker<[SelfSettableDriverStatus]>(value: [])
    let coord = Coordinate(latitude: 44.97, longitude: -93.26)
    let store = TestStore(
      initialState: DriverShiftFeature.State(
        driver: Self.passedDriver(currentStatus: .onBreak),
        activeShift: Self.openShift(),
        currentCoordinate: coord
      )
    ) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      $0.driverShiftAPIClient = DriverShiftAPIClient(
        startShift: { _ in throw DriverAPIError.unimplemented("startShift") },
        endShift: { _ in throw DriverAPIError.unimplemented("endShift") },
        updateStatus: { status in
          await statuses.append(status)
          return Self.passedDriver(currentStatus: .onBreak)
        }
      )
      $0.driverSessionStoreClient = DriverSessionStoreClient(
        read: { nil },
        write: { _ in },
        updateHeartbeat: { _, _, _ in },
        clear: {}
      )
    }

    await store.send(.heartbeatTick)
    await store.finish()
    let recorded = await statuses.value
    XCTAssertEqual(recorded, [.onBreak], "heartbeat must not clobber a deliberate pause")
  }

  func test_deliveriesTick_paused_isNoOp() async {
    // An on-shift but paused driver (unavailable) must not pull the board.
    let store = TestStore(
      initialState: DriverShiftFeature.State(
        driver: Self.passedDriver(currentStatus: .unavailable),
        activeShift: Self.openShift()
      )
    ) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      $0.deliveriesAPIClient = DeliveriesAPIClient(
        list: { throw DriverAPIError.unimplemented("list should not be called while paused") },
        claim: { _ in throw DriverAPIError.unimplemented("claimDelivery") }
      )
    }

    await store.send(.deliveriesTick)
  }

  // MARK: - Status menu

  func test_statusMenuTapped_opensSheet() async {
    let store = TestStore(initialState: DriverShiftFeature.State()) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
    }
    await store.send(.statusMenuTapped) {
      $0.isShowingStatusMenu = true
    }
    await store.send(.statusMenuDismissed) {
      $0.isShowingStatusMenu = false
    }
  }

  func test_statusOptionTapped_postsToServerAndUpdatesDriver() async {
    let onBreakDriver = Self.passedDriver(currentStatus: .onBreak)
    let store = TestStore(
      initialState: DriverShiftFeature.State(
        driver: Self.passedDriver(currentStatus: .online),
        isShowingStatusMenu: true
      )
    ) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      $0.driverShiftAPIClient = DriverShiftAPIClient(
        startShift: { _ in throw DriverAPIError.unimplemented("startShift") },
        endShift: { _ in throw DriverAPIError.unimplemented("endShift") },
        updateStatus: { _ in onBreakDriver }
      )
    }

    await store.send(.statusOptionTapped(.onBreak)) {
      $0.isShowingStatusMenu = false
    }
    await store.receive(\.statusUpdated.success) {
      $0.driver = onBreakDriver
    }
  }

  func test_statusOptionTapped_unavailable_clearsBoardButKeepsShiftRecoverable() async {
    let unavailableDriver = Self.passedDriver(currentStatus: .unavailable)
    let delivery = Self.availableDelivery()
    let store = TestStore(
      initialState: DriverShiftFeature.State(
        driver: Self.passedDriver(currentStatus: .online),
        activeShift: Self.openShift(),
        isShowingStatusMenu: true,
        availableDeliveries: [delivery],
        selectedDelivery: delivery,
        selectedDeliveryRoute: [delivery.pickup, delivery.dropoff]
      )
    ) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      $0.driverShiftAPIClient = DriverShiftAPIClient(
        startShift: { _ in throw DriverAPIError.unimplemented("startShift") },
        endShift: { _ in throw DriverAPIError.unimplemented("endShift") },
        updateStatus: { _ in unavailableDriver }
      )
    }

    await store.send(.statusOptionTapped(.unavailable)) {
      $0.isShowingStatusMenu = false
    }
    await store.receive(\.statusUpdated.success) {
      $0.driver = unavailableDriver
      // Paused → the claimable board and any open sheet are cleared.
      $0.availableDeliveries = []
      $0.selectedDelivery = nil
      $0.selectedDeliveryRoute = nil
    }
    // The shift is still open, so the master toggle reads online and the
    // status pill stays reachable — the path back to Online is intact.
    XCTAssertTrue(store.state.isOnline)
    XCTAssertFalse(store.state.isAcceptingWork)
  }

  func test_statusOptionTapped_recoversFromUnavailableToOnline() async {
    let onlineDriver = Self.passedDriver(currentStatus: .online)
    let store = TestStore(
      initialState: DriverShiftFeature.State(
        driver: Self.passedDriver(currentStatus: .unavailable),
        activeShift: Self.openShift(),
        isShowingStatusMenu: true
      )
    ) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      $0.driverShiftAPIClient = DriverShiftAPIClient(
        startShift: { _ in throw DriverAPIError.unimplemented("startShift") },
        endShift: { _ in throw DriverAPIError.unimplemented("endShift") },
        updateStatus: { _ in onlineDriver }
      )
    }

    await store.send(.statusOptionTapped(.online)) {
      $0.isShowingStatusMenu = false
    }
    await store.receive(\.statusUpdated.success) {
      $0.driver = onlineDriver
    }
    XCTAssertTrue(store.state.isAcceptingWork, "back online → accepting work again")
  }

  // MARK: - Misc UI

  func test_errorBannerDismissed_clearsBanner() async {
    let store = TestStore(
      initialState: DriverShiftFeature.State(errorBanner: "oops")
    ) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
    }
    await store.send(.errorBannerDismissed) {
      $0.errorBanner = nil
    }
  }

  func test_earningsCardTapped_firesDelegate() async {
    let store = TestStore(initialState: DriverShiftFeature.State()) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
    }
    await store.send(.earningsCardTapped)
    await store.receive(\.delegate.openEarningsDetail)
  }

  func test_returnToDeliveryTapped_withActiveOrder_emitsResumeDelegate() async {
    let orderId = UUID(uuidString: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee")!
    let store = TestStore(
      initialState: DriverShiftFeature.State(
        driver: Self.passedDriver(currentStatus: .enRoutePickup, currentOrderId: orderId)
      )
    ) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
    }

    await store.send(.returnToDeliveryTapped)
    await store.receive(\.delegate.resumeActiveDelivery)
  }

  func test_returnToDeliveryTapped_withoutActiveOrder_isNoOp() async {
    let store = TestStore(
      initialState: DriverShiftFeature.State(
        driver: Self.passedDriver(currentStatus: .online)
      )
    ) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
    }

    await store.send(.returnToDeliveryTapped)
  }

  // MARK: - Dispatch offer subscription

  func test_offerReceived_whileOnline_presentsOfferSheet() async {
    let offer = Self.offer(expiresAt: Date(timeIntervalSince1970: 1_700_000_030))
    let store = TestStore(
      initialState: DriverShiftFeature.State(
        driver: Self.passedDriver(currentStatus: .online),
        activeShift: Self.openShift()
      )
    ) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
    }

    await store.send(.offerReceived(offer)) {
      $0.presentedOffer = DispatchOfferFeature.State(offer: offer)
    }
  }

  func test_offerReceived_whileOffline_isNoOp() async {
    let offer = Self.offer(expiresAt: Date(timeIntervalSince1970: 1_700_000_030))
    let store = TestStore(initialState: DriverShiftFeature.State()) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
    }

    await store.send(.offerReceived(offer))
    XCTAssertNil(store.state.presentedOffer)
  }

  func test_offerReceived_whilePaused_isNoOp() async {
    // On shift but unavailable → on-shift, NOT accepting; a stale targeted
    // offer racing the pause must not pop a sheet.
    let offer = Self.offer(expiresAt: Date(timeIntervalSince1970: 1_700_000_030))
    let store = TestStore(
      initialState: DriverShiftFeature.State(
        driver: Self.passedDriver(currentStatus: .unavailable),
        activeShift: Self.openShift()
      )
    ) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
    }

    await store.send(.offerReceived(offer))
    XCTAssertNil(store.state.presentedOffer)
  }

  func test_offerReceived_duplicateId_doesNotReseatSheet() async {
    let offer = Self.offer(expiresAt: Date(timeIntervalSince1970: 1_700_000_030))
    let store = TestStore(
      initialState: DriverShiftFeature.State(
        driver: Self.passedDriver(currentStatus: .online),
        activeShift: Self.openShift(),
        presentedOffer: DispatchOfferFeature.State(offer: offer, secondsRemaining: 12)
      )
    ) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
    }

    await store.send(.offerReceived(offer))
    XCTAssertEqual(
      store.state.presentedOffer?.secondsRemaining,
      12,
      "duplicate-id yield must not stomp the in-flight countdown"
    )
  }

  func test_offerReceived_freshOfferWhileSheetActive_refusesToStack() async {
    let presented = Self.offer(
      id: UUID(uuidString: "00000000-0000-0000-0000-0000000000f1")!,
      expiresAt: Date(timeIntervalSince1970: 1_700_000_030)
    )
    let arriving = Self.offer(
      id: UUID(uuidString: "00000000-0000-0000-0000-0000000000f2")!,
      expiresAt: Date(timeIntervalSince1970: 1_700_000_060)
    )
    let store = TestStore(
      initialState: DriverShiftFeature.State(
        driver: Self.passedDriver(currentStatus: .online),
        activeShift: Self.openShift(),
        presentedOffer: DispatchOfferFeature.State(offer: presented)
      )
    ) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
    }

    await store.send(.offerReceived(arriving))
    XCTAssertEqual(
      store.state.presentedOffer?.offer.id,
      presented.id,
      "the existing sheet wins; the fresh offer waits its turn"
    )
  }

  func test_presentedOfferAcceptedDelegate_emitsAcceptedOrderAndClearsSheet() async {
    let offer = Self.offer(expiresAt: Date(timeIntervalSince1970: 1_700_000_030))
    let store = TestStore(
      initialState: DriverShiftFeature.State(
        driver: Self.passedDriver(currentStatus: .online),
        activeShift: Self.openShift(),
        presentedOffer: DispatchOfferFeature.State(offer: offer)
      )
    ) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
    }
    store.exhaustivity = .off

    await store.send(.presentedOffer(.delegate(.accepted(offer))))
    await store.skipReceivedActions()
    XCTAssertNil(store.state.presentedOffer, "accept delegate clears the presented offer")
  }

  func test_presentedOfferTerminalDelegates_clearSheet() async {
    let offer = Self.offer(expiresAt: Date(timeIntervalSince1970: 1_700_000_030))
    let terminals: [DispatchOfferFeature.Action.Delegate] = [
      .declined(offerId: offer.id),
      .expired(offerId: offer.id),
      .unavailable(offerId: offer.id),
    ]
    for terminal in terminals {
      let store = TestStore(
        initialState: DriverShiftFeature.State(
          driver: Self.passedDriver(currentStatus: .online),
          activeShift: Self.openShift(),
          presentedOffer: DispatchOfferFeature.State(offer: offer)
        )
      ) {
        DriverShiftFeature()
      } withDependencies: {
        Self.disableDependencies(&$0)
      }
      store.exhaustivity = .off

      await store.send(.presentedOffer(.delegate(terminal)))
      XCTAssertNil(store.state.presentedOffer, "terminal delegate \(terminal) must clear sheet")
    }
  }

  func test_offerSheetDismissed_clearsPresentedOffer() async {
    let offer = Self.offer(expiresAt: Date(timeIntervalSince1970: 1_700_000_030))
    let store = TestStore(
      initialState: DriverShiftFeature.State(
        driver: Self.passedDriver(currentStatus: .online),
        activeShift: Self.openShift(),
        presentedOffer: DispatchOfferFeature.State(offer: offer)
      )
    ) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
    }

    await store.send(.offerSheetDismissed) {
      $0.presentedOffer = nil
    }
  }

  func test_toggleOffline_clearsPresentedOffer_andCancelsStream() async {
    let offer = Self.offer(expiresAt: Date(timeIntervalSince1970: 1_700_000_030))
    let shift = Self.openShift()
    let endedShift = DriverShift(
      id: shift.id,
      driverId: shift.driverId,
      startedAt: shift.startedAt,
      endedAt: Date(timeIntervalSince1970: 1_700_003_600),
      startingLocation: shift.startingLocation,
      endingLocation: nil,
      totalMiles: nil,
      totalDeliveries: 0,
      totalEarningsCents: 0
    )
    let store = TestStore(
      initialState: DriverShiftFeature.State(
        driver: Self.passedDriver(currentStatus: .online),
        activeShift: shift,
        locationAuth: .authorizedAlways,
        presentedOffer: DispatchOfferFeature.State(offer: offer)
      )
    ) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      $0.driverShiftAPIClient = DriverShiftAPIClient(
        startShift: { _ in throw DriverAPIError.unimplemented("startShift") },
        endShift: { _ in endedShift },
        updateStatus: { _ in throw DriverAPIError.unimplemented("updateStatus") }
      )
      $0.driverSessionStoreClient = DriverSessionStoreClient(
        read: { nil },
        write: { _ in },
        updateHeartbeat: { _, _, _ in },
        clear: {}
      )
    }
    store.exhaustivity = .off

    await store.send(.toggleOnlineTapped) {
      $0.isPerformingShiftTransition = true
      $0.presentedOffer = nil
    }
    await store.skipReceivedActions()
    XCTAssertNil(store.state.activeShift)
    XCTAssertNil(store.state.presentedOffer)
  }

  func test_offerStreamFinished_isNoOp() async {
    let store = TestStore(
      initialState: DriverShiftFeature.State(
        driver: Self.passedDriver(currentStatus: .online),
        activeShift: Self.openShift()
      )
    ) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
    }

    await store.send(.offerStreamFinished)
    XCTAssertNil(store.state.presentedOffer)
  }

  // MARK: - Open delivery pool

  func test_deliveriesTick_online_loadsBoard() async {
    let delivery = Self.availableDelivery()
    let store = TestStore(
      initialState: DriverShiftFeature.State(
        driver: Self.passedDriver(currentStatus: .online),
        activeShift: Self.openShift()
      )
    ) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      $0.deliveriesAPIClient = DeliveriesAPIClient(
        list: { [delivery] },
        claim: { _ in throw DriverAPIError.unimplemented("claimDelivery") }
      )
    }

    await store.send(.deliveriesTick)
    await store.receive(\.availableDeliveriesLoaded.success) {
      $0.availableDeliveries = [delivery]
    }
  }

  func test_deliveriesTick_offline_isNoOp() async {
    let store = TestStore(
      initialState: DriverShiftFeature.State(driver: Self.passedDriver(currentStatus: .offline))
    ) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      // list throws so a stray fetch would surface as an unexpected effect.
      $0.deliveriesAPIClient = DeliveriesAPIClient(
        list: { throw DriverAPIError.unimplemented("list should not be called offline") },
        claim: { _ in throw DriverAPIError.unimplemented("claimDelivery") }
      )
    }

    await store.send(.deliveriesTick)
  }

  func test_deliveriesTick_onActiveDelivery_isNoOp() async {
    let store = TestStore(
      initialState: DriverShiftFeature.State(
        driver: Self.passedDriver(currentStatus: .enRoutePickup),
        activeShift: Self.openShift()
      )
    ) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      $0.deliveriesAPIClient = DeliveriesAPIClient(
        list: { throw DriverAPIError.unimplemented("list should not be called mid-delivery") },
        claim: { _ in throw DriverAPIError.unimplemented("claimDelivery") }
      )
    }

    await store.send(.deliveriesTick)
  }

  func test_availableDeliveriesLoaded_prunesSelectedWhenGone() async {
    let stillThere = Self.availableDelivery()
    let claimedAway = Self.availableDelivery(
      orderId: UUID(uuidString: "00000000-0000-0000-0000-0000000000bb")!,
      shortCode: "GONE"
    )
    let store = TestStore(
      initialState: DriverShiftFeature.State(
        driver: Self.passedDriver(currentStatus: .online),
        activeShift: Self.openShift(),
        availableDeliveries: [stillThere, claimedAway],
        selectedDelivery: claimedAway,
        selectedDeliveryRoute: [claimedAway.pickup, claimedAway.dropoff]
      )
    ) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
    }

    // A refresh that no longer carries the selected delivery drops the sheet.
    await store.send(.availableDeliveriesLoaded(.success([stillThere]))) {
      $0.availableDeliveries = [stillThere]
      $0.selectedDelivery = nil
      $0.selectedDeliveryRoute = nil
    }
  }

  func test_deliveryPinTapped_setsSelectionAndLoadsRoute() async {
    let delivery = Self.availableDelivery()
    let routeCoords = [delivery.pickup, Coordinate(latitude: 44.98, longitude: -93.27), delivery.dropoff]
    let store = TestStore(
      initialState: DriverShiftFeature.State(
        driver: Self.passedDriver(currentStatus: .online),
        activeShift: Self.openShift(),
        availableDeliveries: [delivery]
      )
    ) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      $0.directionsClient = .test(
        route: RouteDirections(
          polyline: routeCoords,
          steps: [],
          expectedTravelTimeSeconds: 600,
          distanceMeters: 2_100
        )
      )
    }

    await store.send(.deliveryPinTapped(delivery)) {
      $0.selectedDelivery = delivery
      $0.selectedDeliveryRoute = nil
      $0.deliveryDetailError = nil
    }
    await store.receive(\.deliveryRouteLoaded) {
      $0.selectedDeliveryRoute = routeCoords
    }
  }

  func test_claimDelivery_success_emitsAcceptedDelegateAndRemovesPin() async {
    let delivery = Self.availableDelivery()
    let other = Self.availableDelivery(
      orderId: UUID(uuidString: "00000000-0000-0000-0000-0000000000cc")!,
      shortCode: "KEEP"
    )
    let store = TestStore(
      initialState: DriverShiftFeature.State(
        driver: Self.passedDriver(currentStatus: .online),
        activeShift: Self.openShift(),
        availableDeliveries: [delivery, other],
        selectedDelivery: delivery,
        selectedDeliveryRoute: [delivery.pickup, delivery.dropoff]
      )
    ) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      $0.deliveriesAPIClient = DeliveriesAPIClient(
        list: { [] },
        claim: { orderId in orderId }
      )
    }

    await store.send(.claimDeliveryTapped) {
      $0.isClaimingDelivery = true
      $0.deliveryDetailError = nil
    }
    await store.receive(\.claimDeliveryResponse.success) {
      $0.isClaimingDelivery = false
      $0.availableDeliveries = [other]
      $0.selectedDelivery = nil
      $0.selectedDeliveryRoute = nil
    }
    await store.receive(\.delegate.acceptedOffer)
  }

  func test_claimDelivery_alreadyClaimed_dropsPinAndBanners() async {
    let delivery = Self.availableDelivery()
    let conflict = APIError.server(
      status: 409,
      envelope: ErrorEnvelope(
        error: ErrorEnvelope.ErrorBody(
          code: "DRIVER_DELIVERY_ALREADY_CLAIMED",
          message: "this delivery is no longer available"
        )
      )
    )
    let store = TestStore(
      initialState: DriverShiftFeature.State(
        driver: Self.passedDriver(currentStatus: .online),
        activeShift: Self.openShift(),
        availableDeliveries: [delivery],
        selectedDelivery: delivery,
        selectedDeliveryRoute: [delivery.pickup, delivery.dropoff]
      )
    ) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      $0.deliveriesAPIClient = DeliveriesAPIClient(
        list: { [] },
        claim: { _ in throw conflict }
      )
    }

    await store.send(.claimDeliveryTapped) {
      $0.isClaimingDelivery = true
      $0.deliveryDetailError = nil
    }
    await store.receive(\.claimDeliveryResponse.failure) {
      $0.isClaimingDelivery = false
      $0.availableDeliveries = []
      $0.selectedDelivery = nil
      $0.selectedDeliveryRoute = nil
      $0.errorBanner = "Another driver grabbed that delivery."
    }
  }

  func test_claimDelivery_recoverableError_keepsSheetWithError() async {
    let delivery = Self.availableDelivery()
    let store = TestStore(
      initialState: DriverShiftFeature.State(
        driver: Self.passedDriver(currentStatus: .online),
        activeShift: Self.openShift(),
        availableDeliveries: [delivery],
        selectedDelivery: delivery
      )
    ) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      $0.deliveriesAPIClient = DeliveriesAPIClient(
        list: { [] },
        claim: { _ in throw APIError.transport(URLError(.notConnectedToInternet)) }
      )
    }

    await store.send(.claimDeliveryTapped) {
      $0.isClaimingDelivery = true
      $0.deliveryDetailError = nil
    }
    await store.receive(\.claimDeliveryResponse.failure) {
      $0.isClaimingDelivery = false
      $0.deliveryDetailError = "Couldn't reach DankDash. Check your connection."
    }
    // Sheet stays up for retry; the pin is not dropped.
    XCTAssertEqual(store.state.selectedDelivery, delivery)
    XCTAssertEqual(store.state.availableDeliveries, [delivery])
  }

  func test_deliveryDetailDismissed_clearsSelection() async {
    let delivery = Self.availableDelivery()
    let store = TestStore(
      initialState: DriverShiftFeature.State(
        driver: Self.passedDriver(currentStatus: .online),
        activeShift: Self.openShift(),
        availableDeliveries: [delivery],
        selectedDelivery: delivery,
        selectedDeliveryRoute: [delivery.pickup, delivery.dropoff],
        deliveryDetailError: "stale error"
      )
    ) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
    }

    await store.send(.deliveryDetailDismissed) {
      $0.selectedDelivery = nil
      $0.selectedDeliveryRoute = nil
      $0.deliveryDetailError = nil
    }
    // The pin remains on the board — dismissing is a pass, not a removal.
    XCTAssertEqual(store.state.availableDeliveries, [delivery])
  }

  // MARK: - Realtime dispatch-board events

  func test_dispatchEvent_offerNew_whileOnlineAndFree_fetchesAndPresentsOffer() async {
    let offer = Self.offer(expiresAt: Date(timeIntervalSince1970: 1_700_000_030))
    let store = TestStore(
      initialState: DriverShiftFeature.State(
        driver: Self.passedDriver(currentStatus: .online),
        activeShift: Self.openShift()
      )
    ) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      // The push carries ids only; the reducer fetches the authoritative
      // pending list and mounts it via `.offerReceived`.
      $0.offerSubscriptionClient = OfferSubscriptionClient(
        stream: { AsyncStream { $0.finish() } },
        fetchPending: { [offer] }
      )
    }

    await store.send(.dispatchEventReceived(.offerNew(offerId: offer.id)))
    await store.receive(\.offerReceived) {
      $0.presentedOffer = DispatchOfferFeature.State(offer: offer)
    }
  }

  func test_dispatchEvent_offerNew_whileSheetPresented_doesNotFetch() async {
    let presented = Self.offer(expiresAt: Date(timeIntervalSince1970: 1_700_000_030))
    let store = TestStore(
      initialState: DriverShiftFeature.State(
        driver: Self.passedDriver(currentStatus: .online),
        activeShift: Self.openShift(),
        presentedOffer: DispatchOfferFeature.State(offer: presented)
      )
    ) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      // fetchPending is left as `.unimplemented` returning []; if the
      // reducer wrongly fetched, the refuse-to-stack guard still holds, but
      // the point is it must NOT run the effect at all — no `.offerReceived`
      // is received (the TestStore fails on an unexpected received action).
    }

    await store.send(.dispatchEventReceived(.offerNew(offerId: UUID())))
    XCTAssertEqual(store.state.presentedOffer?.offer.id, presented.id)
  }

  func test_dispatchEvent_offerNew_whileOffline_isNoOp() async {
    let store = TestStore(initialState: DriverShiftFeature.State()) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
    }

    await store.send(.dispatchEventReceived(.offerNew(offerId: UUID())))
    XCTAssertNil(store.state.presentedOffer)
  }

  func test_dispatchEvent_offerExpired_matchingSheet_dismissesIt() async {
    let offer = Self.offer(expiresAt: Date(timeIntervalSince1970: 1_700_000_030))
    let store = TestStore(
      initialState: DriverShiftFeature.State(
        driver: Self.passedDriver(currentStatus: .online),
        activeShift: Self.openShift(),
        presentedOffer: DispatchOfferFeature.State(offer: offer)
      )
    ) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
    }

    await store.send(.dispatchEventReceived(.offerExpired(offerId: offer.id))) {
      $0.presentedOffer = nil
    }
  }

  func test_dispatchEvent_offerExpired_nonMatchingSheet_isNoOp() async {
    let offer = Self.offer(expiresAt: Date(timeIntervalSince1970: 1_700_000_030))
    let store = TestStore(
      initialState: DriverShiftFeature.State(
        driver: Self.passedDriver(currentStatus: .online),
        activeShift: Self.openShift(),
        presentedOffer: DispatchOfferFeature.State(offer: offer)
      )
    ) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
    }

    await store.send(.dispatchEventReceived(.offerExpired(offerId: UUID())))
    XCTAssertEqual(store.state.presentedOffer?.offer.id, offer.id)
  }

  func test_dispatchEvent_deliveryClaimed_removesPinFromBoard() async {
    let claimed = Self.availableDelivery(
      orderId: UUID(uuidString: "00000000-0000-0000-0000-0000000000aa")!
    )
    let kept = Self.availableDelivery(
      orderId: UUID(uuidString: "00000000-0000-0000-0000-0000000000ab")!,
      shortCode: "CD34"
    )
    let store = TestStore(
      initialState: DriverShiftFeature.State(
        driver: Self.passedDriver(currentStatus: .online),
        activeShift: Self.openShift(),
        availableDeliveries: [claimed, kept]
      )
    ) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
    }

    await store.send(.dispatchEventReceived(.deliveryClaimed(orderId: claimed.orderId))) {
      $0.availableDeliveries = [kept]
    }
  }

  func test_dispatchEvent_deliveryClaimed_forSelectedPin_clearsSheetAndRoute() async {
    let claimed = Self.availableDelivery()
    let store = TestStore(
      initialState: DriverShiftFeature.State(
        driver: Self.passedDriver(currentStatus: .online),
        activeShift: Self.openShift(),
        availableDeliveries: [claimed],
        selectedDelivery: claimed,
        selectedDeliveryRoute: [claimed.pickup, claimed.dropoff],
        deliveryDetailError: "stale"
      )
    ) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
    }

    await store.send(.dispatchEventReceived(.deliveryClaimed(orderId: claimed.orderId))) {
      $0.availableDeliveries = []
      $0.selectedDelivery = nil
      $0.selectedDeliveryRoute = nil
      $0.deliveryDetailError = nil
    }
  }

  // MARK: - Go-online conflict recovery (DRIVER_SHIFT_ALREADY_ACTIVE)

  func test_goOnline_alreadyActiveConflict_recoversByEndThenRetry() async {
    // The wedge: the driver appears offline client-side, but the server
    // reports a live residual shift. Go-online must end it and retry the start
    // once, landing online — not banner a dead error.
    let shift = Self.openShift()
    let startAttempts = Locker<Int>(value: 0)
    let endCalls = Locker<Int>(value: 0)
    let store = TestStore(
      initialState: DriverShiftFeature.State(
        driver: Self.passedDriver(currentStatus: .offline),
        currentCoordinate: Coordinate(latitude: 44.9778, longitude: -93.2650),
        locationAuth: .authorizedAlways
      )
    ) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      $0.backgroundLocationClient = .test(status: .authorizedAlways)
      $0.driverRealtimeClient = Self.capturingRealtime()
      $0.driverShiftAPIClient = DriverShiftAPIClient(
        startShift: { _ in
          await startAttempts.increment()
          if await startAttempts.value == 1 { throw Self.shiftAlreadyActiveError() }
          return shift
        },
        endShift: { _ in
          await endCalls.increment()
          return shift
        },
        updateStatus: { _ in throw DriverAPIError.unimplemented("updateStatus") }
      )
      $0.driverSessionStoreClient = Self.noopSessionStore()
      $0.continuousClock = TestClock()
      $0.date = .constant(Date(timeIntervalSince1970: 1_700_000_000))
    }
    store.exhaustivity = .off

    await store.send(.toggleOnlineTapped)
    await store.skipReceivedActions()

    XCTAssertEqual(store.state.activeShift, shift, "recovery lands the driver online")
    XCTAssertEqual(store.state.driver?.currentStatus, .online)
    XCTAssertFalse(store.state.isPerformingShiftTransition)
    XCTAssertNil(store.state.errorBanner)
    let attempts = await startAttempts.value
    let ends = await endCalls.value
    XCTAssertEqual(attempts, 2, "start tried once, conflicted, retried once")
    XCTAssertEqual(ends, 1, "the residual shift was ended before the retry")

    await store.skipInFlightEffects()
  }

  func test_goOnline_conflictPersistsOnRetry_bannersWithoutLooping() async {
    // If the retry also conflicts, surface the error and stop — never recurse.
    let startAttempts = Locker<Int>(value: 0)
    let store = TestStore(
      initialState: DriverShiftFeature.State(
        driver: Self.passedDriver(currentStatus: .offline),
        currentCoordinate: Coordinate(latitude: 44.9778, longitude: -93.2650),
        locationAuth: .authorizedAlways
      )
    ) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      $0.backgroundLocationClient = .test(status: .authorizedAlways)
      $0.driverShiftAPIClient = DriverShiftAPIClient(
        startShift: { _ in
          await startAttempts.increment()
          throw Self.shiftAlreadyActiveError()
        },
        endShift: { _ in Self.openShift() },
        updateStatus: { _ in throw DriverAPIError.unimplemented("updateStatus") }
      )
      $0.driverSessionStoreClient = Self.noopSessionStore()
      $0.continuousClock = TestClock()
      $0.date = .constant(Date(timeIntervalSince1970: 1_700_000_000))
    }
    store.exhaustivity = .off

    await store.send(.toggleOnlineTapped)
    await store.skipReceivedActions()

    XCTAssertNil(store.state.activeShift)
    XCTAssertFalse(store.state.isPerformingShiftTransition)
    XCTAssertEqual(store.state.errorBanner, "an open shift is already active")
    let attempts = await startAttempts.value
    XCTAssertEqual(attempts, 2, "exactly one retry — no infinite loop")
  }

  // MARK: - Server-driven shift end (inactivity auto-expiry)

  func test_dispatchEvent_shiftEnded_tearsDownToOfflineWithBanner() async {
    let shift = Self.openShift()
    let disconnects = Locker<Int>(value: 0)
    let store = TestStore(
      initialState: DriverShiftFeature.State(
        driver: Self.passedDriver(currentStatus: .online),
        activeShift: shift,
        currentCoordinate: Coordinate(latitude: 44.97, longitude: -93.26),
        availableDeliveries: [Self.availableDelivery()]
      )
    ) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
      $0.driverRealtimeClient = Self.capturingRealtime(disconnects: disconnects)
      $0.backgroundLocationClient = BackgroundLocationClient(
        authorizationStatus: { .authorizedAlways },
        requestAlwaysAuthorization: { .authorizedAlways },
        beginUpdates: { _ in },
        endUpdates: { },
        setUpdateMode: { _ in },
        locationUpdates: { AsyncStream { $0.finish() } }
      )
      $0.driverSessionStoreClient = Self.noopSessionStore()
    }
    store.exhaustivity = .off

    await store.send(.dispatchEventReceived(.shiftEnded(shiftId: shift.id)))
    // Drain the teardown effect (endUpdates + disconnect + session clear).
    await store.finish()

    XCTAssertNil(store.state.activeShift)
    XCTAssertEqual(store.state.driver?.currentStatus, .offline)
    XCTAssertEqual(store.state.errorBanner, "You were taken offline due to inactivity.")
    XCTAssertEqual(store.state.availableDeliveries, [])
    let dropped = await disconnects.value
    XCTAssertEqual(dropped, 1, "the /driver socket is torn down when the shift ends")
  }

  func test_dispatchEvent_shiftEnded_forADifferentShift_isIgnored() async {
    let store = TestStore(
      initialState: DriverShiftFeature.State(
        driver: Self.passedDriver(currentStatus: .online),
        activeShift: Self.openShift()
      )
    ) {
      DriverShiftFeature()
    } withDependencies: {
      Self.disableDependencies(&$0)
    }

    // A stale event for a shift we're no longer running must not tear down the
    // current one.
    await store.send(.dispatchEventReceived(.shiftEnded(shiftId: UUID())))
    XCTAssertNotNil(store.state.activeShift)
    XCTAssertNil(store.state.errorBanner)
  }

  // MARK: - State helpers

  func test_isOnline_requiresShiftAndOnShiftStatus() {
    var state = DriverShiftFeature.State()
    XCTAssertFalse(state.isOnline)
    state.activeShift = Self.openShift()
    state.driver = Self.passedDriver(currentStatus: .offline)
    XCTAssertFalse(state.isOnline, "shift on disk but server says offline → not online")
    state.driver = Self.passedDriver(currentStatus: .online)
    XCTAssertTrue(state.isOnline)
  }

  func test_isOnline_trueForPausedSubstatuses_soTheToggleAndPillStayReachable() {
    var state = DriverShiftFeature.State(activeShift: Self.openShift())
    // The bug: `unavailable` read as "not on shift", which disabled the
    // status pill (no path back) and made the toggle try to start an
    // already-open shift. Both paused substatuses are now on-shift.
    state.driver = Self.passedDriver(currentStatus: .unavailable)
    XCTAssertTrue(state.isOnline, "unavailable is a soft pause, still on shift")
    state.driver = Self.passedDriver(currentStatus: .onBreak)
    XCTAssertTrue(state.isOnline, "on_break is a soft pause, still on shift")
  }

  func test_isAcceptingWork_onlyTrueWhenOnlineAndOnShift() {
    var state = DriverShiftFeature.State(activeShift: Self.openShift())
    state.driver = Self.passedDriver(currentStatus: .online)
    XCTAssertTrue(state.isAcceptingWork)
    for paused in [DriverStatus.onBreak, .unavailable, .enRoutePickup, .enRouteDropoff] {
      state.driver = Self.passedDriver(currentStatus: paused)
      XCTAssertFalse(state.isAcceptingWork, "\(paused) must not pull work")
    }
    // Online status but no open shift → not accepting either.
    state.activeShift = nil
    state.driver = Self.passedDriver(currentStatus: .online)
    XCTAssertFalse(state.isAcceptingWork, "no shift → not accepting")
  }

  func test_isShiftToggleInteractive_blocksDuringActiveDelivery() {
    var state = DriverShiftFeature.State()
    XCTAssertTrue(state.isShiftToggleInteractive)
    state.driver = Self.passedDriver(currentStatus: .enRoutePickup)
    XCTAssertFalse(state.isShiftToggleInteractive, "active delivery blocks toggle")
    state.driver = Self.passedDriver(currentStatus: .online)
    state.isPerformingShiftTransition = true
    XCTAssertFalse(state.isShiftToggleInteractive, "transition in flight blocks toggle")
  }

  // MARK: - Fixtures

  nonisolated private static func passedDriver(
    currentStatus: DriverStatus = .offline,
    lastStatusChangeAt: Date = Date(timeIntervalSince1970: 1_700_000_000),
    currentOrderId: UUID? = nil
  ) -> Driver {
    Driver(
      id: UUID(uuidString: "00000000-0000-0000-0000-0000000000d1")!,
      userId: UUID(uuidString: "00000000-0000-0000-0000-0000000000a1")!,
      vehicle: Vehicle(make: "Honda", model: "Civic", year: 2021, plate: "ABC123", color: "Blue"),
      insuranceDocKey: nil,
      insuranceExpiresAt: "2026-01-01",
      backgroundCheckPassedAt: "2024-01-15T12:00:00Z",
      backgroundCheckProviderRef: "veriff-session-abc",
      currentStatus: currentStatus,
      lastStatusChangeAt: lastStatusChangeAt,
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

  /// The server's 409 for a live residual shift — the surface the go-online
  /// self-recovery keys on. `message` is what the banner shows if recovery
  /// ultimately fails.
  nonisolated private static func shiftAlreadyActiveError() -> APIError {
    APIError.server(
      status: 409,
      envelope: ErrorEnvelope(
        error: ErrorEnvelope.ErrorBody(
          code: "DRIVER_SHIFT_ALREADY_ACTIVE",
          message: "an open shift is already active"
        )
      )
    )
  }

  nonisolated private static func openShift() -> DriverShift {
    DriverShift(
      id: UUID(uuidString: "00000000-0000-0000-0000-0000000000c1")!,
      driverId: UUID(uuidString: "00000000-0000-0000-0000-0000000000d1")!,
      startedAt: Date(timeIntervalSince1970: 1_700_000_000),
      endedAt: nil,
      startingLocation: Coordinate(latitude: 44.9778, longitude: -93.2650),
      endingLocation: nil,
      totalMiles: nil,
      totalDeliveries: 0,
      totalEarningsCents: 0
    )
  }

  /// A `DriverRealtimeClient` that records every published coordinate and
  /// counts `disconnect()` calls, so idle-publish tests can assert exactly
  /// what left the device without a live socket.
  nonisolated private static func capturingRealtime(
    published: Locker<[Coordinate]>? = nil,
    disconnects: Locker<Int>? = nil
  ) -> DriverRealtimeClient {
    DriverRealtimeClient(
      publishLocation: { coord in await published?.append(coord) },
      events: { AsyncStream { $0.finish() } },
      disconnect: { await disconnects?.increment() }
    )
  }

  nonisolated private static func noopSessionStore() -> DriverSessionStoreClient {
    DriverSessionStoreClient(
      read: { nil },
      write: { _ in },
      updateHeartbeat: { _, _, _ in },
      clear: {}
    )
  }

  nonisolated private static func todayEarnings() -> DriverEarnings {
    DriverEarnings(
      period: .today,
      since: Date(timeIntervalSince1970: 1_699_956_000),
      until: Date(timeIntervalSince1970: 1_700_042_400),
      tipsCents: 1_500,
      deliveryFeesCents: 3_200,
      deliveriesCount: 3,
      totalCents: 4_700
    )
  }

  nonisolated private static func offer(
    id: UUID = UUID(uuidString: "00000000-0000-0000-0000-0000000000f1")!,
    expiresAt: Date,
    status: DispatchOffer.Status = .offered
  ) -> DispatchOffer {
    DispatchOffer(
      id: id,
      orderId: UUID(uuidString: "00000000-0000-0000-0000-0000000000e1")!,
      driverId: UUID(uuidString: "00000000-0000-0000-0000-0000000000d1")!,
      offeredAt: expiresAt.addingTimeInterval(-30),
      expiresAt: expiresAt,
      payoutEstimateCents: 1_250,
      distanceMiles: Decimal(string: "2.4") ?? 0,
      status: status,
      respondedAt: nil,
      declineReason: nil
    )
  }

  nonisolated private static func availableDelivery(
    orderId: UUID = UUID(uuidString: "00000000-0000-0000-0000-0000000000aa")!,
    shortCode: String = "AB12",
    tipCents: Int = 500
  ) -> AvailableDelivery {
    AvailableDelivery(
      orderId: orderId,
      shortCode: shortCode,
      dispensaryId: UUID(uuidString: "00000000-0000-0000-0000-0000000000c2")!,
      pickupName: "Bloom Dispensary",
      pickup: Coordinate(latitude: 44.9778, longitude: -93.2650),
      dropoff: Coordinate(latitude: 44.9836, longitude: -93.2766),
      tipCents: tipCents,
      totalCents: 8_240,
      distanceMeters: 2_100,
      awaitingDriverAt: Date(timeIntervalSince1970: 1_700_000_000)
    )
  }

  nonisolated private static func activeSnapshot() -> DriverSessionStore.Snapshot {
    DriverSessionStore.Snapshot(
      shiftId: UUID(uuidString: "00000000-0000-0000-0000-0000000000c1")!,
      startedAt: Date(timeIntervalSince1970: 1_700_000_000),
      lastKnownLocationLat: 44.9778,
      lastKnownLocationLng: -93.2650,
      lastHeartbeatAt: Date(timeIntervalSince1970: 1_700_000_000)
    )
  }

  /// Wire safe stubs across every dependency so a forgotten override
  /// surfaces as a TestStore "unexpected effect" rather than hitting
  /// the live binding.
  static func disableDependencies(_ values: inout DependencyValues) {
    values.backgroundLocationClient = .unimplemented
    values.batteryMonitorClient = .unimplemented
    values.driverRealtimeClient = .unimplemented
    values.driverShiftAPIClient = .unimplemented
    values.driverAppAPIClient = .unimplemented
    values.driverHeatmapAPIClient = .unimplemented
    values.driverSessionStoreClient = .unimplemented
    values.dispatchOfferAPIClient = .unimplemented
    values.offerSubscriptionClient = .unimplemented
    // Open-pool board: default to an empty list so the online side-effect
    // fan-out (which now includes a deliveries poll) is a clean no-op in
    // tests that don't exercise the pool. Claim is left throwing so an
    // unexpected claim surfaces. directionsClient keeps its `.unimplemented`
    // test value — only pin-tap tests need a real route.
    values.deliveriesAPIClient = DeliveriesAPIClient(
      list: { [] },
      claim: { _ in throw DriverAPIError.unimplemented("claimDelivery") }
    )
    values.hapticsClient = .noop
    values.continuousClock = ImmediateClock()
    values.date = .constant(Date(timeIntervalSince1970: 1_700_000_000))
  }
}

// MARK: - Helpers

private struct HeartbeatRecord: Sendable, Equatable {
  let lat: Double?
  let lng: Double?
  let at: Date
}

private actor Locker<T: Sendable> {
  private(set) var value: T
  init(value: T) { self.value = value }
  func set(_ newValue: T) { self.value = newValue }
}

private extension Locker where T == [LocationUpdateMode] {
  func append(_ mode: LocationUpdateMode) { value.append(mode) }
}

private extension Locker where T == [SelfSettableDriverStatus] {
  func append(_ status: SelfSettableDriverStatus) { value.append(status) }
}

private extension Locker where T == [HeartbeatRecord] {
  func append(_ record: HeartbeatRecord) { value.append(record) }
}

private extension Locker where T == [Coordinate] {
  func append(_ coord: Coordinate) { value.append(coord) }
}

private extension Locker where T == Int {
  func increment() { value += 1 }
}
