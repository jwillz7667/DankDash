import XCTest
import Foundation
import ComposableArchitecture
import DankDashNetwork
import DankDashStorage
@testable import DankDashFeatures

/// M-20 / M-22: what happens around sign-in and sign-out outside the
/// reducers — the push-token registration lifecycle, the server-side
/// sign-out sequence, and the session generation that keeps a stale
/// refresh from resurrecting a cleared session.
@MainActor
final class SessionLifecycleTests: XCTestCase {
  private let baseURL = URL(string: "https://api.dankdash.test")!

  // MARK: - SessionClient.live

  func test_signOut_retiresPushToken_thenLogsOutWithRefreshToken_thenClears() async throws {
    let interceptor = InMemoryAuthInterceptor(access: "access.jwt", refresh: "refresh.opaque")
    let requests = LockIsolated<[String]>([])
    let session = RecordingSession(requests: requests) { request in
      (Data(), Self.response(request, status: 204))
    }
    let apiClient = APIClient(baseURL: baseURL, session: session, interceptor: interceptor)
    let pushCalls = LockIsolated<[String]>([])
    let client = SessionClient.live(
      apiClient: apiClient,
      events: SessionEventBroadcaster(),
      registerPushToken: { pushCalls.withValue { $0.append("register") } },
      unregisterPushToken: {
        // Must run while the session is still alive.
        let access = try? await interceptor.accessToken()
        pushCalls.withValue { $0.append("unregister:\(access ?? "nil")") }
      },
      forgetPushToken: { pushCalls.withValue { $0.append("forget") } }
    )

    await client.signOut()

    XCTAssertEqual(pushCalls.value, ["unregister:access.jwt"])
    XCTAssertEqual(requests.value, ["POST /v1/auth/logout refreshToken=refresh.opaque"])
    let refresh = await interceptor.refreshToken()
    XCTAssertNil(refresh, "Local tokens are cleared once the server calls are done.")
  }

  func test_signOut_serverFailure_stillClearsLocalSession() async throws {
    let interceptor = InMemoryAuthInterceptor(access: "access.jwt", refresh: "refresh.opaque")
    let session = RecordingSession(requests: LockIsolated([])) { _ in
      throw URLError(.notConnectedToInternet)
    }
    let apiClient = APIClient(baseURL: baseURL, session: session, interceptor: interceptor)
    let client = SessionClient.live(
      apiClient: apiClient,
      events: SessionEventBroadcaster(),
      registerPushToken: {},
      unregisterPushToken: {},
      forgetPushToken: {}
    )

    await client.signOut()

    let refresh = await interceptor.refreshToken()
    XCTAssertNil(refresh)
  }

  func test_signOut_doesNotWipeSessionStartedWhileServerCallsWereInFlight() async throws {
    let interceptor = InMemoryAuthInterceptor(access: "old.access", refresh: "old.refresh")
    let session = RecordingSession(requests: LockIsolated([])) { request in
      // A new sign-in lands while logout is on the wire.
      await interceptor.persist(tokens: TokenPairDTO(
        accessToken: "new.access",
        refreshToken: "new.refresh",
        accessTokenExpiresAt: "2026-05-20T13:00:00Z",
        refreshTokenExpiresAt: "2026-06-20T13:00:00Z"
      ))
      return (Data(), Self.response(request, status: 204))
    }
    let apiClient = APIClient(baseURL: baseURL, session: session, interceptor: interceptor)
    let client = SessionClient.live(
      apiClient: apiClient,
      events: SessionEventBroadcaster(),
      registerPushToken: {},
      unregisterPushToken: {},
      forgetPushToken: {}
    )

    await client.signOut()

    let refresh = await interceptor.refreshToken()
    XCTAssertEqual(refresh, "new.refresh")
  }

  func test_discardLocalSession_makesNoServerCalls() async throws {
    let interceptor = InMemoryAuthInterceptor(access: "access.jwt", refresh: "refresh.opaque")
    let requests = LockIsolated<[String]>([])
    let session = RecordingSession(requests: requests) { request in
      (Data(), Self.response(request, status: 204))
    }
    let apiClient = APIClient(baseURL: baseURL, session: session, interceptor: interceptor)
    let pushCalls = LockIsolated<[String]>([])
    let client = SessionClient.live(
      apiClient: apiClient,
      events: SessionEventBroadcaster(),
      registerPushToken: {},
      unregisterPushToken: { pushCalls.withValue { $0.append("unregister") } },
      forgetPushToken: { pushCalls.withValue { $0.append("forget") } }
    )

    await client.discardLocalSession()

    XCTAssertEqual(requests.value, [])
    XCTAssertEqual(pushCalls.value, ["forget"])
    let refresh = await interceptor.refreshToken()
    XCTAssertNil(refresh)
  }

  func test_didInvalidate_forgetsPushTokenWithoutServerCalls() async throws {
    let interceptor = InMemoryAuthInterceptor()
    let requests = LockIsolated<[String]>([])
    let session = RecordingSession(requests: requests) { request in
      (Data(), Self.response(request, status: 204))
    }
    let pushCalls = LockIsolated<[String]>([])
    let client = SessionClient.live(
      apiClient: APIClient(baseURL: baseURL, session: session, interceptor: interceptor),
      events: SessionEventBroadcaster(),
      registerPushToken: {},
      unregisterPushToken: { pushCalls.withValue { $0.append("unregister") } },
      forgetPushToken: { pushCalls.withValue { $0.append("forget") } }
    )

    await client.didInvalidate()

    XCTAssertEqual(requests.value, [], "no session left: the DELETE can't be sent")
    XCTAssertEqual(pushCalls.value, ["forget"])
  }

  // MARK: - PushTokenRegistrar

  func test_registrar_registersTokenAndStoresServerId_thenUnregistersById() async throws {
    let defaults = try XCTUnwrap(UserDefaults(suiteName: "test.push.\(UUID().uuidString)"))
    let interceptor = InMemoryAuthInterceptor(access: "access.jwt", refresh: "refresh.opaque")
    let requests = LockIsolated<[String]>([])
    let session = RecordingSession(requests: requests) { request in
      if request.httpMethod == "POST" {
        let body = """
        { "pushToken": { "id": "01935F3D-0000-7000-8000-0000000000AA", "deviceId": "d",
          "platform": "ios", "appVariant": "driver", "isActive": true,
          "createdAt": "2026-05-01T00:00:00.000Z", "updatedAt": "2026-05-01T00:00:00.000Z" } }
        """.data(using: .utf8)!
        return (body, Self.response(request, status: 201))
      }
      return (Data(), Self.response(request, status: 204))
    }
    let registrar = PushTokenRegistrar(
      deviceIdKey: "test.deviceId",
      appVariant: .driver,
      apiClient: APIClient(baseURL: baseURL, session: session, interceptor: interceptor),
      pushClient: .unimplemented,
      defaults: defaults
    )

    await registrar.receivedDeviceToken(Data(repeating: 0xAB, count: 32))
    XCTAssertEqual(registrar.registeredTokenId, "01935F3D-0000-7000-8000-0000000000AA")

    await registrar.unregister()
    XCTAssertNil(registrar.registeredTokenId)
    XCTAssertEqual(requests.value.count, 2)
    XCTAssertTrue(requests.value[0].hasPrefix("POST /v1/me/push-tokens apnsToken=abababab"))
    XCTAssertEqual(requests.value[1], "DELETE /v1/me/push-tokens/01935f3d-0000-7000-8000-0000000000aa")
  }

  func test_registrar_signedOut_defersRegistrationUntilSignIn() async throws {
    let defaults = try XCTUnwrap(UserDefaults(suiteName: "test.push.\(UUID().uuidString)"))
    let interceptor = InMemoryAuthInterceptor()
    let requests = LockIsolated<[String]>([])
    let session = RecordingSession(requests: requests) { request in
      let body = #"{ "pushToken": { "id": "row-1" } }"#.data(using: .utf8)!
      return (body, Self.response(request, status: 201))
    }
    let registrar = PushTokenRegistrar(
      deviceIdKey: "test.deviceId",
      appVariant: .consumer,
      apiClient: APIClient(baseURL: baseURL, session: session, interceptor: interceptor),
      pushClient: .unimplemented,
      defaults: defaults
    )

    // APNs hands over a token at launch, before anyone signs in.
    await registrar.receivedDeviceToken(Data(repeating: 0x01, count: 32))
    XCTAssertEqual(requests.value, [], "No session: nothing is sent.")
    XCTAssertNil(registrar.registeredTokenId)

    // The user signs in; the root's didSignIn re-posts the remembered token.
    await interceptor.persist(tokens: TokenPairDTO(
      accessToken: "access.jwt",
      refreshToken: "refresh.opaque",
      accessTokenExpiresAt: "2026-05-20T13:00:00Z",
      refreshTokenExpiresAt: "2026-06-20T13:00:00Z"
    ))
    await registrar.registerCurrentToken()
    XCTAssertEqual(registrar.registeredTokenId, "row-1")
  }

  // MARK: - KeychainAuthInterceptor session generation

  func test_keychainInterceptor_refreshAfterClear_isRejected() async {
    let interceptor = KeychainAuthInterceptor(
      keychain: KeychainStore(service: "test.dankdash.\(UUID().uuidString)"),
      cache: SessionTokenCache(),
      logSubsystem: "test"
    )
    let pair = TokenPairDTO(
      accessToken: "a",
      refreshToken: "r",
      accessTokenExpiresAt: "2026-05-20T13:00:00Z",
      refreshTokenExpiresAt: "2026-06-20T13:00:00Z"
    )
    await interceptor.persist(tokens: pair)
    let generation = await interceptor.sessionGeneration()

    await interceptor.clearTokens()

    let persisted = await interceptor.persistRefreshed(tokens: pair, ifGeneration: generation)
    XCTAssertFalse(persisted, "A refresh that started before sign-out must not write back.")
    let staleClear = await interceptor.clearTokens(ifGeneration: generation)
    XCTAssertFalse(staleClear)
    let current = await interceptor.sessionGeneration()
    let refreshed = await interceptor.persistRefreshed(tokens: pair, ifGeneration: current)
    XCTAssertTrue(refreshed)
    await interceptor.clearTokens()
  }

  // MARK: - Helpers

  private nonisolated static func response(_ request: URLRequest, status: Int) -> HTTPURLResponse {
    HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!
  }
}

/// Closure-backed transport that records `METHOD /path [key=value]` for
/// each request (the first string field of a JSON body, enough to check
/// what was sent without a full decoder).
private struct RecordingSession: URLSessionProtocol {
  let requests: LockIsolated<[String]>
  let handler: @Sendable (URLRequest) async throws -> (Data, URLResponse)

  func data(for request: URLRequest) async throws -> (Data, URLResponse) {
    var line = "\(request.httpMethod ?? "?") \(request.url?.path ?? "?")"
    if let body = request.httpBody,
       let json = try? JSONSerialization.jsonObject(with: body) as? [String: Any] {
      for key in ["refreshToken", "apnsToken"] {
        if let value = json[key] as? String {
          line += " \(key)=\(value)"
        }
      }
    }
    requests.withValue { $0.append(line) }
    return try await handler(request)
  }
}
