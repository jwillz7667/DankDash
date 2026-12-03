import XCTest
@testable import DankDashNetwork

/// End-to-end tests of the APIClient using URLProtocolMock to script
/// HTTP responses. Verifies header injection, body shape, the
/// 401-refresh-retry dance, and error envelope propagation.
final class APIClientTests: XCTestCase {
  private var session: URLSession!
  private var client: APIClient!
  private var interceptor: InMemoryAuthInterceptor!

  private let baseURL = URL(string: "https://api.dankdash.test")!

  override func setUp() async throws {
    try await super.setUp()
    URLProtocolMock.reset()
    session = URLSession.mocked()
    interceptor = InMemoryAuthInterceptor(access: "initial.access", refresh: "initial.refresh")
    client = APIClient(
      baseURL: baseURL,
      session: session as URLSessionProtocol,
      interceptor: interceptor
    )
  }

  override func tearDown() async throws {
    URLProtocolMock.reset()
    session = nil
    client = nil
    interceptor = nil
    try await super.tearDown()
  }

  func test_login_sendsBodyAndDecodesAuthenticatedResponse() async throws {
    URLProtocolMock.handler = { request in
      XCTAssertEqual(request.url?.absoluteString, "https://api.dankdash.test/v1/auth/login")
      XCTAssertEqual(request.httpMethod, "POST")
      XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), "application/json")
      XCTAssertNil(request.value(forHTTPHeaderField: "Authorization"))
      let response = HTTPURLResponse(
        url: request.url!,
        statusCode: 200,
        httpVersion: nil,
        headerFields: nil
      )!
      let body = """
      {
        "status": "authenticated",
        "user": \(Self.userJSON),
        "tokens": \(Self.tokensJSON)
      }
      """.data(using: .utf8)!
      return (response, body)
    }

    let response = try await client.send(
      AuthEndpoints.login(.init(email: "you@dankdash.test", password: "Sup3rsecret!"))
    )
    guard case let .authenticated(user, _) = response else {
      return XCTFail("expected authenticated branch, got \(response)")
    }
    XCTAssertEqual(user.email, "you@dankdash.test")
  }

  func test_authenticatedCall_setsBearerHeader() async throws {
    URLProtocolMock.handler = { request in
      XCTAssertEqual(
        request.value(forHTTPHeaderField: "Authorization"),
        "Bearer initial.access"
      )
      let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
      return (response, Self.userJSON.data(using: .utf8))
    }

    _ = try await client.send(MeEndpoints.current())
  }

  func test_401TriggersRefreshAndRetriesOnce() async throws {
    let originalRequestCount = LockedInt(0)

    URLProtocolMock.handler = { request in
      let path = request.url?.path ?? ""
      if path == "/v1/me" {
        let count = originalRequestCount.increment()
        if count == 1 {
          let response = HTTPURLResponse(url: request.url!, statusCode: 401, httpVersion: nil, headerFields: nil)!
          let envelope = """
          { "error": { "code": "AUTH_TOKEN_EXPIRED", "message": "expired", "details": {} } }
          """.data(using: .utf8)!
          return (response, envelope)
        } else {
          XCTAssertEqual(
            request.value(forHTTPHeaderField: "Authorization"),
            "Bearer refreshed.access"
          )
          let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
          return (response, Self.userJSON.data(using: .utf8))
        }
      }
      if path == "/v1/auth/refresh" {
        let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
        let body = """
        { "tokens": {
          "accessToken": "refreshed.access",
          "refreshToken": "refreshed.refresh",
          "accessTokenExpiresAt": "2026-01-15T10:15:00.000Z",
          "refreshTokenExpiresAt": "2026-02-14T10:00:00.000Z",
          "tokenType": "Bearer"
        }}
        """.data(using: .utf8)!
        return (response, body)
      }
      XCTFail("unexpected path: \(path)")
      let response = HTTPURLResponse(url: request.url!, statusCode: 500, httpVersion: nil, headerFields: nil)!
      return (response, nil)
    }

    let user = try await client.send(MeEndpoints.current())
    XCTAssertEqual(user.email, "you@dankdash.test")

    // After refresh, the interceptor should hold the new token pair.
    let newAccess = try await interceptor.accessToken()
    XCTAssertEqual(newAccess, "refreshed.access")
    XCTAssertEqual(originalRequestCount.value, 2)
  }

  func test_refreshFailureClearsTokensAndThrowsUnauthorized() async throws {
    URLProtocolMock.handler = { request in
      let path = request.url?.path ?? ""
      if path == "/v1/me" {
        let response = HTTPURLResponse(url: request.url!, statusCode: 401, httpVersion: nil, headerFields: nil)!
        let envelope = """
        { "error": { "code": "AUTH_TOKEN_EXPIRED", "message": "expired", "details": {} } }
        """.data(using: .utf8)!
        return (response, envelope)
      }
      if path == "/v1/auth/refresh" {
        let response = HTTPURLResponse(url: request.url!, statusCode: 401, httpVersion: nil, headerFields: nil)!
        let envelope = """
        { "error": { "code": "AUTH_REFRESH_REVOKED", "message": "revoked", "details": {} } }
        """.data(using: .utf8)!
        return (response, envelope)
      }
      XCTFail("unexpected path: \(path)")
      let response = HTTPURLResponse(url: request.url!, statusCode: 500, httpVersion: nil, headerFields: nil)!
      return (response, nil)
    }

    do {
      _ = try await client.send(MeEndpoints.current())
      XCTFail("expected throw")
    } catch let error as APIError {
      guard case .unauthorized = error else {
        return XCTFail("expected .unauthorized, got \(error)")
      }
    }
    let cleared = await interceptor.refreshToken()
    XCTAssertNil(cleared)
  }

  func test_missingRefreshToken_throwsNoRefreshToken() async throws {
    interceptor = InMemoryAuthInterceptor(access: "x", refresh: nil)
    client = APIClient(
      baseURL: baseURL,
      session: session as URLSessionProtocol,
      interceptor: interceptor
    )
    URLProtocolMock.handler = { request in
      let response = HTTPURLResponse(url: request.url!, statusCode: 401, httpVersion: nil, headerFields: nil)!
      return (response, nil)
    }

    do {
      _ = try await client.send(MeEndpoints.current())
      XCTFail("expected throw")
    } catch let error as APIError {
      guard case .noRefreshToken = error else {
        return XCTFail("expected .noRefreshToken, got \(error)")
      }
    }
  }

  func test_serverError_surfacesEnvelope() async throws {
    URLProtocolMock.handler = { request in
      let response = HTTPURLResponse(url: request.url!, statusCode: 409, httpVersion: nil, headerFields: nil)!
      let body = """
      { "error": { "code": "AUTH_EMAIL_TAKEN", "message": "already registered", "details": {} } }
      """.data(using: .utf8)!
      return (response, body)
    }

    do {
      _ = try await client.send(
        AuthEndpoints.register(.init(
          email: "x@dankdash.test",
          password: "Aaaaaaaaaaaa1",
          dateOfBirth: "2000-01-01",
          firstName: "X",
          lastName: "Y"
        ))
      )
      XCTFail("expected throw")
    } catch let error as APIError {
      guard case let .server(status, envelope) = error else {
        return XCTFail("expected .server, got \(error)")
      }
      XCTAssertEqual(status, 409)
      XCTAssertEqual(envelope.error.code, "AUTH_EMAIL_TAKEN")
    }
  }

  func test_emptyBody202_decodesAsEmptyResponse() async throws {
    URLProtocolMock.handler = { request in
      XCTAssertEqual(request.url?.path, "/v1/auth/forgot-password")
      XCTAssertEqual(request.httpMethod, "POST")
      XCTAssertNil(request.value(forHTTPHeaderField: "Authorization"))
      let response = HTTPURLResponse(url: request.url!, statusCode: 202, httpVersion: nil, headerFields: nil)!
      return (response, Data())  // 202 Accepted, no body
    }

    let result = try await client.send(
      AuthEndpoints.forgotPassword(.init(email: "you@dankdash.test"))
    )
    XCTAssertEqual(result, EmptyResponse())
  }

  func test_noContent204_decodesAsEmptyResponse() async throws {
    URLProtocolMock.handler = { request in
      XCTAssertEqual(request.url?.path, "/v1/auth/reset-password")
      let response = HTTPURLResponse(url: request.url!, statusCode: 204, httpVersion: nil, headerFields: nil)!
      return (response, nil)  // 204 No Content — URLSession surfaces this as empty Data
    }

    let result = try await client.send(
      AuthEndpoints.resetPassword(.init(code: "ABCD-EFGH-JKMN", newPassword: "brandnewpass12"))
    )
    XCTAssertEqual(result, EmptyResponse())
  }

  // MARK: - Driver role change (403 DRIVER_ROLE_CHANGED)

  /// A driver approved mid-session still holds a customer-role access
  /// token. The driver guard answers 403 DRIVER_ROLE_CHANGED; the client
  /// refreshes (the rotated token carries the new role) and retries once.
  func test_403DriverRoleChanged_refreshesAndRetriesOnce() async throws {
    let originalRequestCount = LockedInt(0)
    let refreshCount = LockedInt(0)

    URLProtocolMock.handler = { request in
      let path = request.url?.path ?? ""
      if path == "/v1/me" {
        let count = originalRequestCount.increment()
        if count == 1 {
          let response = HTTPURLResponse(url: request.url!, statusCode: 403, httpVersion: nil, headerFields: nil)!
          return (response, Self.driverRoleChangedEnvelope)
        }
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer refreshed.access")
        let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
        return (response, Self.userJSON.data(using: .utf8))
      }
      if path == "/v1/auth/refresh" {
        _ = refreshCount.increment()
        let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
        return (response, Self.refreshedTokensBody)
      }
      XCTFail("unexpected path: \(path)")
      let response = HTTPURLResponse(url: request.url!, statusCode: 500, httpVersion: nil, headerFields: nil)!
      return (response, nil)
    }

    let user = try await client.send(MeEndpoints.current())

    XCTAssertEqual(user.email, "you@dankdash.test")
    XCTAssertEqual(originalRequestCount.value, 2)
    XCTAssertEqual(refreshCount.value, 1)
    let newAccess = try await interceptor.accessToken()
    XCTAssertEqual(newAccess, "refreshed.access")
  }

  /// The refreshed token still predates the role change (or the server
  /// keeps answering DRIVER_ROLE_CHANGED): one refresh, one retry, then the
  /// envelope surfaces. No loop, and the session survives because a 403 is
  /// not an authentication failure.
  func test_403DriverRoleChangedTwice_retriesOnlyOnceAndSurfacesEnvelope() async throws {
    let originalRequestCount = LockedInt(0)
    let refreshCount = LockedInt(0)

    URLProtocolMock.handler = { request in
      if request.url?.path == "/v1/auth/refresh" {
        _ = refreshCount.increment()
        let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
        return (response, Self.refreshedTokensBody)
      }
      _ = originalRequestCount.increment()
      let response = HTTPURLResponse(url: request.url!, statusCode: 403, httpVersion: nil, headerFields: nil)!
      return (response, Self.driverRoleChangedEnvelope)
    }

    do {
      _ = try await client.send(MeEndpoints.current())
      XCTFail("expected throw")
    } catch let error as APIError {
      guard case let .server(status, envelope) = error else {
        return XCTFail("expected .server, got \(error)")
      }
      XCTAssertEqual(status, 403)
      XCTAssertEqual(envelope.error.code, "DRIVER_ROLE_CHANGED")
    }

    XCTAssertEqual(originalRequestCount.value, 2)
    XCTAssertEqual(refreshCount.value, 1)
    let refresh = await interceptor.refreshToken()
    XCTAssertEqual(refresh, "refreshed.refresh", "A 403 must not end the session.")
  }

  /// Any other 403 is a plain authorization failure: no refresh.
  func test_403OtherCode_doesNotRefresh() async throws {
    URLProtocolMock.handler = { request in
      XCTAssertEqual(request.url?.path, "/v1/me", "a generic 403 must not trigger a refresh")
      let response = HTTPURLResponse(url: request.url!, statusCode: 403, httpVersion: nil, headerFields: nil)!
      let body = """
      { "error": { "code": "FORBIDDEN", "message": "nope", "details": {} } }
      """.data(using: .utf8)!
      return (response, body)
    }

    do {
      _ = try await client.send(MeEndpoints.current())
      XCTFail("expected throw")
    } catch let error as APIError {
      guard case let .server(status, envelope) = error else {
        return XCTFail("expected .server, got \(error)")
      }
      XCTAssertEqual(status, 403)
      XCTAssertEqual(envelope.error.code, "FORBIDDEN")
    }
    XCTAssertEqual(URLProtocolMock.capturedRequests.count, 1)
  }

  // MARK: - validAccessToken (socket-handshake path)

  func test_validAccessToken_freshJWT_returnsWithoutRefreshing() async throws {
    let access = Self.jwt(expiringIn: 3600)
    interceptor = InMemoryAuthInterceptor(access: access, refresh: "initial.refresh")
    client = APIClient(
      baseURL: baseURL,
      session: session as URLSessionProtocol,
      interceptor: interceptor
    )
    URLProtocolMock.handler = { request in
      XCTFail("fresh token must not trigger a refresh, hit \(request.url?.path ?? "?")")
      let response = HTTPURLResponse(url: request.url!, statusCode: 500, httpVersion: nil, headerFields: nil)!
      return (response, nil)
    }

    let token = try await client.validAccessToken()

    XCTAssertEqual(token, access)
  }

  func test_validAccessToken_expiredJWT_refreshesAndReturnsRotatedToken() async throws {
    let access = Self.jwt(expiringIn: -10)
    interceptor = InMemoryAuthInterceptor(access: access, refresh: "initial.refresh")
    client = APIClient(
      baseURL: baseURL,
      session: session as URLSessionProtocol,
      interceptor: interceptor
    )
    URLProtocolMock.handler = { request in
      XCTAssertEqual(request.url?.path, "/v1/auth/refresh")
      let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
      let body = """
      { "tokens": {
        "accessToken": "refreshed.access",
        "refreshToken": "refreshed.refresh",
        "accessTokenExpiresAt": "2026-01-15T10:15:00.000Z",
        "refreshTokenExpiresAt": "2026-02-14T10:00:00.000Z",
        "tokenType": "Bearer"
      }}
      """.data(using: .utf8)!
      return (response, body)
    }

    let token = try await client.validAccessToken()

    XCTAssertEqual(token, "refreshed.access")
    let storedRefresh = await interceptor.refreshToken()
    XCTAssertEqual(storedRefresh, "refreshed.refresh")
  }

  func test_validAccessToken_jwtInsideSkewWindow_refreshes() async throws {
    // 30s of remaining life is inside the 60s skew window — the server's
    // clockTolerance could already consider it dead, so refresh up front.
    let access = Self.jwt(expiringIn: 30)
    interceptor = InMemoryAuthInterceptor(access: access, refresh: "initial.refresh")
    client = APIClient(
      baseURL: baseURL,
      session: session as URLSessionProtocol,
      interceptor: interceptor
    )
    let refreshCount = LockedInt(0)
    URLProtocolMock.handler = { request in
      XCTAssertEqual(request.url?.path, "/v1/auth/refresh")
      _ = refreshCount.increment()
      let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
      let body = """
      { "tokens": {
        "accessToken": "refreshed.access",
        "refreshToken": "refreshed.refresh",
        "accessTokenExpiresAt": "2026-01-15T10:15:00.000Z",
        "refreshTokenExpiresAt": "2026-02-14T10:00:00.000Z",
        "tokenType": "Bearer"
      }}
      """.data(using: .utf8)!
      return (response, body)
    }

    let token = try await client.validAccessToken()

    XCTAssertEqual(token, "refreshed.access")
    XCTAssertEqual(refreshCount.value, 1)
  }

  func test_validAccessToken_opaqueToken_passesThrough() async throws {
    // Not a JWT — expiry is undecidable client-side, so hand it over and
    // let the server arbitrate (the socket error handler covers rejects).
    URLProtocolMock.handler = { request in
      XCTFail("opaque token must not trigger a refresh, hit \(request.url?.path ?? "?")")
      let response = HTTPURLResponse(url: request.url!, statusCode: 500, httpVersion: nil, headerFields: nil)!
      return (response, nil)
    }

    let token = try await client.validAccessToken()

    XCTAssertEqual(token, "initial.access")
  }

  func test_validAccessToken_refreshRejection_clearsTokensAndThrows() async throws {
    let access = Self.jwt(expiringIn: -10)
    interceptor = InMemoryAuthInterceptor(access: access, refresh: "initial.refresh")
    client = APIClient(
      baseURL: baseURL,
      session: session as URLSessionProtocol,
      interceptor: interceptor
    )
    URLProtocolMock.handler = { request in
      XCTAssertEqual(request.url?.path, "/v1/auth/refresh")
      let response = HTTPURLResponse(url: request.url!, statusCode: 401, httpVersion: nil, headerFields: nil)!
      let envelope = """
      { "error": { "code": "AUTH_REFRESH_REVOKED", "message": "revoked", "details": {} } }
      """.data(using: .utf8)!
      return (response, envelope)
    }

    do {
      _ = try await client.validAccessToken()
      XCTFail("expected throw")
    } catch let error as APIError {
      guard case .unauthorized = error else {
        return XCTFail("expected .unauthorized, got \(error)")
      }
    }
    let cleared = await interceptor.refreshToken()
    XCTAssertNil(cleared)
  }

  // MARK: - Session ownership (M-22, L-23)

  /// A wrong password on the public login endpoint is a plain error: the
  /// envelope surfaces and a stored session (another account on the same
  /// device, or a session the app is re-authenticating) is untouched.
  func test_publicEndpoint401_surfacesEnvelope_andKeepsStoredSession() async throws {
    URLProtocolMock.handler = { request in
      XCTAssertEqual(request.url?.path, "/v1/auth/login")
      let response = HTTPURLResponse(url: request.url!, statusCode: 401, httpVersion: nil, headerFields: nil)!
      let envelope = """
      { "error": { "code": "AUTH_INVALID_CREDENTIALS", "message": "Wrong email or password.", "details": {} } }
      """.data(using: .utf8)!
      return (response, envelope)
    }

    do {
      _ = try await client.send(
        AuthEndpoints.login(.init(email: "you@dankdash.test", password: "wrong-password"))
      )
      XCTFail("expected throw")
    } catch let error as APIError {
      guard case let .server(status, envelope) = error else {
        return XCTFail("expected .server, got \(error)")
      }
      XCTAssertEqual(status, 401)
      XCTAssertEqual(envelope.error.code, "AUTH_INVALID_CREDENTIALS")
    }

    let access = try await interceptor.accessToken()
    XCTAssertEqual(access, "initial.access", "A public-endpoint 401 must not clear the stored session.")
    let refresh = await interceptor.refreshToken()
    XCTAssertEqual(refresh, "initial.refresh")
  }

  func test_refreshRejection_broadcastsInvalidation() async throws {
    let events = SessionEventBroadcaster()
    client = APIClient(
      baseURL: baseURL,
      session: session as URLSessionProtocol,
      interceptor: interceptor,
      sessionEvents: events
    )
    let invalidations = await events.invalidations()
    URLProtocolMock.handler = { request in
      // Both the original call and the refresh are rejected.
      let response = HTTPURLResponse(url: request.url!, statusCode: 401, httpVersion: nil, headerFields: nil)!
      let envelope = """
      { "error": { "code": "AUTH_REFRESH_REVOKED", "message": "revoked", "details": {} } }
      """.data(using: .utf8)!
      return (response, envelope)
    }

    do {
      _ = try await client.send(MeEndpoints.current())
      XCTFail("expected throw")
    } catch let error as APIError {
      guard case .unauthorized = error else {
        return XCTFail("expected .unauthorized, got \(error)")
      }
    }

    var iterator = invalidations.makeAsyncIterator()
    let reason = await iterator.next()
    XCTAssertEqual(reason, .unauthorized)
    let refresh = await interceptor.refreshToken()
    XCTAssertNil(refresh)
  }

  /// The server revoked the session: the refresh succeeds but the rotated
  /// access token is rejected too. That second 401 is terminal.
  func test_retryStill401AfterRefresh_clearsSessionAndBroadcasts() async throws {
    let events = SessionEventBroadcaster()
    client = APIClient(
      baseURL: baseURL,
      session: session as URLSessionProtocol,
      interceptor: interceptor,
      sessionEvents: events
    )
    let invalidations = await events.invalidations()
    URLProtocolMock.handler = { request in
      if request.url?.path == "/v1/auth/refresh" {
        let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
        return (response, Self.refreshedTokensBody)
      }
      let response = HTTPURLResponse(url: request.url!, statusCode: 401, httpVersion: nil, headerFields: nil)!
      return (response, nil)
    }

    do {
      _ = try await client.send(MeEndpoints.current())
      XCTFail("expected throw")
    } catch let error as APIError {
      guard case .unauthorized = error else {
        return XCTFail("expected .unauthorized, got \(error)")
      }
    }

    var iterator = invalidations.makeAsyncIterator()
    let reason = await iterator.next()
    XCTAssertEqual(reason, .unauthorized)
    let refresh = await interceptor.refreshToken()
    XCTAssertNil(refresh)
  }

  /// M-22 root cause: a refresh in flight when the user signs out used to
  /// write the rotated pair back after the clear, so the next launch found
  /// a session and silently signed the user back in.
  func test_refreshResolvingAfterSignOut_doesNotRepersistTokens() async throws {
    let interceptor = InMemoryAuthInterceptor(access: "stale.access", refresh: "initial.refresh")
    let scripted = ScriptedSession { request in
      if request.url?.path == "/v1/auth/refresh" {
        // The user signs out while the refresh is on the wire.
        await interceptor.clearTokens()
        let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
        return (Self.refreshedTokensBody, response)
      }
      let response = HTTPURLResponse(url: request.url!, statusCode: 401, httpVersion: nil, headerFields: nil)!
      return (Data(), response)
    }
    let client = APIClient(baseURL: baseURL, session: scripted, interceptor: interceptor)

    do {
      _ = try await client.send(MeEndpoints.current())
      XCTFail("expected throw")
    } catch let error as APIError {
      guard case .unauthorized = error else {
        return XCTFail("expected .unauthorized, got \(error)")
      }
    }

    let refresh = await interceptor.refreshToken()
    XCTAssertNil(refresh, "The rotated pair belongs to a session that ended; it must not be written back.")
    do {
      _ = try await interceptor.accessToken()
      XCTFail("expected no access token after sign-out")
    } catch {
      XCTAssertEqual(String(describing: error), "unauthorized")
    }
  }

  func test_endSession_clearsOnlyWhenGenerationUnchanged() async throws {
    let generation = await client.sessionGeneration()
    // A new sign-in persists a fresh pair and bumps the generation.
    await interceptor.persist(tokens: TokenPairDTO(
      accessToken: "next.access",
      refreshToken: "next.refresh",
      accessTokenExpiresAt: "2026-01-15T10:15:00.000Z",
      refreshTokenExpiresAt: "2026-02-14T10:00:00.000Z"
    ))

    let clearedStale = await client.endSession(ifGeneration: generation)
    XCTAssertFalse(clearedStale, "A sign-out that started before the new sign-in must not wipe it.")
    let stillThere = await interceptor.refreshToken()
    XCTAssertEqual(stillThere, "next.refresh")

    let current = await client.sessionGeneration()
    let cleared = await client.endSession(ifGeneration: current)
    XCTAssertTrue(cleared)
    let gone = await interceptor.refreshToken()
    XCTAssertNil(gone)
  }

  func test_logoutEndpoint_sendsRefreshTokenBodyWithBearer() async throws {
    URLProtocolMock.handler = { request in
      XCTAssertEqual(request.url?.path, "/v1/auth/logout")
      XCTAssertEqual(request.httpMethod, "POST")
      XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer initial.access")
      let response = HTTPURLResponse(url: request.url!, statusCode: 204, httpVersion: nil, headerFields: nil)!
      return (response, nil)
    }

    let result = try await client.send(AuthEndpoints.logout(LogoutRequestDTO(refreshToken: "initial.refresh")))

    XCTAssertEqual(result, EmptyResponse())
    let body = URLProtocolMock.capturedRequests.first.flatMap(Self.bodyData(of:))
    let json = body.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: String] }
    XCTAssertEqual(json, ["refreshToken": "initial.refresh"])
  }

  func test_pushTokenEndpoints_registerDecodesIdAndDeleteTargetsIt() async throws {
    URLProtocolMock.handler = { request in
      let response: HTTPURLResponse
      switch (request.httpMethod, request.url?.path) {
      case ("POST", "/v1/me/push-tokens"):
        response = HTTPURLResponse(url: request.url!, statusCode: 201, httpVersion: nil, headerFields: nil)!
        let body = """
        { "pushToken": { "id": "01935f3d-0000-7000-8000-0000000000aa", "deviceId": "d", "platform": "ios",
          "appVariant": "consumer", "isActive": true,
          "createdAt": "2026-05-01T00:00:00.000Z", "updatedAt": "2026-05-01T00:00:00.000Z" } }
        """.data(using: .utf8)!
        return (response, body)
      case ("DELETE", "/v1/me/push-tokens/01935f3d-0000-7000-8000-0000000000aa"):
        response = HTTPURLResponse(url: request.url!, statusCode: 204, httpVersion: nil, headerFields: nil)!
        return (response, nil)
      default:
        XCTFail("unexpected \(request.httpMethod ?? "?") \(request.url?.path ?? "?")")
        response = HTTPURLResponse(url: request.url!, statusCode: 500, httpVersion: nil, headerFields: nil)!
        return (response, nil)
      }
    }

    let registered = try await client.send(NotificationsEndpoints.registerDevice(
      body: RegisterDeviceRequestDTO(apnsToken: String(repeating: "a", count: 64), deviceId: UUID(), appVariant: .consumer)
    ))
    XCTAssertEqual(registered.pushToken.id, "01935f3d-0000-7000-8000-0000000000aa")
    _ = try await client.send(NotificationsEndpoints.deregisterDevice(id: registered.pushToken.id))
  }

  func test_unverifiedExpiry_decodesBase64urlPayload() {
    let exp = Date(timeIntervalSince1970: 1_750_000_000)
    let decoded = APIClient.unverifiedExpiry(ofJWT: Self.jwt(expiringAt: exp))
    XCTAssertNotNil(decoded)
    XCTAssertEqual(decoded!.timeIntervalSince1970, exp.timeIntervalSince1970, accuracy: 1)
  }

  func test_unverifiedExpiry_nonJWT_returnsNil() {
    XCTAssertNil(APIClient.unverifiedExpiry(ofJWT: "opaque-token"))
    XCTAssertNil(APIClient.unverifiedExpiry(ofJWT: "two.segments"))
    XCTAssertNil(APIClient.unverifiedExpiry(ofJWT: "bad.!!!not-base64!!!.sig"))
  }

  // MARK: - Fixtures

  private static let driverRoleChangedEnvelope = """
  { "error": { "code": "DRIVER_ROLE_CHANGED",
    "message": "the access token predates a role change; refresh the session and retry",
    "details": { "tokenRole": "customer", "currentRole": "driver" } } }
  """.data(using: .utf8)!

  private static let refreshedTokensBody = """
  { "tokens": {
    "accessToken": "refreshed.access",
    "refreshToken": "refreshed.refresh",
    "accessTokenExpiresAt": "2026-01-15T10:15:00.000Z",
    "refreshTokenExpiresAt": "2026-02-14T10:00:00.000Z",
    "tokenType": "Bearer"
  }}
  """.data(using: .utf8)!

  /// `URLProtocol` usually hands the body over as a stream; read either.
  private static func bodyData(of request: URLRequest) -> Data? {
    if let body = request.httpBody { return body }
    guard let stream = request.httpBodyStream else { return nil }
    stream.open()
    defer { stream.close() }
    var data = Data()
    var buffer = [UInt8](repeating: 0, count: 1024)
    while stream.hasBytesAvailable {
      let read = stream.read(&buffer, maxLength: buffer.count)
      guard read > 0 else { break }
      data.append(buffer, count: read)
    }
    return data
  }

  /// Unsigned JWT-shaped token whose payload carries only `exp`.
  /// `unverifiedExpiry` never checks the signature, so a fake third
  /// segment is enough to exercise the real base64url decode path.
  private static func jwt(expiringIn seconds: TimeInterval) -> String {
    jwt(expiringAt: Date(timeIntervalSinceNow: seconds))
  }

  private static func jwt(expiringAt exp: Date) -> String {
    let header = base64url(#"{"alg":"ES256","typ":"JWT"}"#)
    let payload = base64url("{\"exp\":\(exp.timeIntervalSince1970)}")
    return "\(header).\(payload).fakesig"
  }

  private static func base64url(_ json: String) -> String {
    Data(json.utf8).base64EncodedString()
      .replacingOccurrences(of: "+", with: "-")
      .replacingOccurrences(of: "/", with: "_")
      .replacingOccurrences(of: "=", with: "")
  }

  private static let userJSON = """
  {
    "id": "550e8400-e29b-41d4-a716-446655440000",
    "email": "you@dankdash.test",
    "phone": null,
    "firstName": "Test",
    "lastName": "User",
    "role": "customer",
    "status": "active",
    "kycVerified": false,
    "mfaEnabled": false,
    "createdAt": "2026-01-15T10:00:00.000Z"
  }
  """

  private static let tokensJSON = """
  {
    "accessToken": "access.jwt.value",
    "refreshToken": "refresh.opaque.value",
    "accessTokenExpiresAt": "2026-01-15T10:15:00.000Z",
    "refreshTokenExpiresAt": "2026-02-14T10:00:00.000Z",
    "tokenType": "Bearer"
  }
  """
}

/// `URLSessionProtocol` driven by an async closure, so a test can perform
/// actor work (e.g. sign out) while a request is "on the wire".
private struct ScriptedSession: URLSessionProtocol {
  let handler: @Sendable (URLRequest) async throws -> (Data, URLResponse)

  func data(for request: URLRequest) async throws -> (Data, URLResponse) {
    try await handler(request)
  }
}

/// Thread-safe Int counter so concurrent test handlers can increment
/// safely. NSLock works fine in Swift 6 strict concurrency.
private final class LockedInt: @unchecked Sendable {
  private let lock = NSLock()
  private var _value: Int

  init(_ value: Int) { self._value = value }

  func increment() -> Int {
    lock.lock(); defer { lock.unlock() }
    _value += 1
    return _value
  }

  var value: Int {
    lock.lock(); defer { lock.unlock() }
    return _value
  }
}
