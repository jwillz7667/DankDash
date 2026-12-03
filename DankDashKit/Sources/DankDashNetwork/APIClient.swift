import Foundation

/// Lightweight wrapper around URLSession that owns auth-header injection
/// and the single-shot refresh-retry dance (on 401, and on 403
/// DRIVER_ROLE_CHANGED after a role promotion). Designed so feature
/// reducers can be tested by stubbing `AuthInterceptor` and
/// `URLSessionProtocol` without touching the network.
///
/// **No retries beyond the auth refresh.** Other transient failures bubble
/// to the caller; TCA reducers are the natural place to encode "retry on
/// failure" UX policy.
///
/// **Session ownership.** Only authenticated endpoints can end the local
/// session. A 401 that the refresh path cannot cure clears the tokens
/// (guarded by the session generation captured when the request started,
/// so a stale failure never wipes a newer session) and broadcasts on
/// ``SessionEventBroadcaster`` so the root reducers tear the app down. A
/// 401 from a public endpoint (wrong password on login) is just an error:
/// it surfaces the server envelope and leaves any stored session alone.
public actor APIClient {
  private let baseURL: URL
  private let session: URLSessionProtocol
  private let interceptor: AuthInterceptor
  private let sessionEvents: SessionEventBroadcaster?
  private let encoder: JSONEncoder
  private let decoder: JSONDecoder
  private var refreshTask: Task<Void, Error>?

  public init(
    baseURL: URL,
    session: URLSessionProtocol,
    interceptor: AuthInterceptor,
    sessionEvents: SessionEventBroadcaster? = nil
  ) {
    self.baseURL = baseURL
    self.session = session
    self.interceptor = interceptor
    self.sessionEvents = sessionEvents
    self.encoder = APIClient.makeEncoder()
    self.decoder = APIClient.makeDecoder()
  }

  /// Convenience initializer that uses `URLSession.shared`. The actor
  /// wrapping makes `URLSession` callable across actors.
  public init(
    baseURL: URL,
    interceptor: AuthInterceptor,
    sessionEvents: SessionEventBroadcaster? = nil
  ) {
    self.init(
      baseURL: baseURL,
      session: URLSession.shared as URLSessionProtocol,
      interceptor: interceptor,
      sessionEvents: sessionEvents
    )
  }

  // MARK: - Public surface

  /// Issues a request expecting a Decodable body. Authenticated calls
  /// (i.e. `endpoint.requiresAuth == true`) get the bearer header
  /// applied, and a single 401 triggers a refresh + retry.
  public func send<Response: Decodable & Sendable>(
    _ endpoint: Endpoint<Response>
  ) async throws -> Response {
    let data = try await sendForData(endpoint, allowRetry: true)
    return try decode(Response.self, from: data)
  }

  /// Issues a request whose response body is ignored. Returns when the
  /// server replies with any 2xx.
  public func sendIgnoringResponse(_ endpoint: Endpoint<Void>) async throws {
    _ = try await sendForData(endpoint, allowRetry: true)
  }

  /// Access token guaranteed fresh enough to hand to a non-HTTP
  /// transport. HTTP callers self-heal on 401 (`sendForData` refreshes
  /// and retries), but a Socket.io handshake has no such retry layer —
  /// the library replays whatever token it connected with. Callers that
  /// embed the token in a handshake use this instead of a raw store
  /// read: when the stored JWT is expired or within a 60s skew window,
  /// it refreshes up-front through the same single-flight path the 401
  /// dance uses, then returns the rotated token.
  public func validAccessToken() async throws -> String {
    let generation = await interceptor.sessionGeneration()
    let token = try await interceptor.accessToken()
    guard let expiresAt = Self.unverifiedExpiry(ofJWT: token),
          expiresAt.timeIntervalSinceNow < 60 else {
      return token
    }
    try await refreshOrInvalidate(generation: generation)
    return try await interceptor.accessToken()
  }

  /// Current session generation (see ``AuthInterceptor``). Sign-out
  /// captures it before its best-effort server calls and hands it back to
  /// ``endSession(ifGeneration:)``.
  public func sessionGeneration() async -> UInt64 {
    await interceptor.sessionGeneration()
  }

  /// The stored refresh token, for `POST /v1/auth/logout`.
  public func currentRefreshToken() async -> String? {
    await interceptor.refreshToken()
  }

  /// Ends the local session: cancels any in-flight refresh (its result is
  /// discarded by the generation check even if the network call already
  /// returned) and clears the tokens, unless a newer session started
  /// since `generation` was read. Returns whether it cleared.
  @discardableResult
  public func endSession(ifGeneration generation: UInt64) async -> Bool {
    refreshTask?.cancel()
    refreshTask = nil
    return await interceptor.clearTokens(ifGeneration: generation)
  }

  /// Reads the `exp` claim without verifying the signature — validation
  /// is the server's job; this only decides whether a refresh round-trip
  /// is worth doing before a handshake. Returns nil for opaque or
  /// malformed tokens, which callers treat as "assume still valid" and
  /// let the server arbitrate.
  static func unverifiedExpiry(ofJWT token: String) -> Date? {
    let segments = token.split(separator: ".")
    guard segments.count == 3 else { return nil }
    var base64 = segments[1]
      .replacingOccurrences(of: "-", with: "+")
      .replacingOccurrences(of: "_", with: "/")
    while base64.count % 4 != 0 { base64.append("=") }
    guard let payload = Data(base64Encoded: base64) else { return nil }
    struct Claims: Decodable { let exp: Double }
    guard let claims = try? JSONDecoder().decode(Claims.self, from: payload) else { return nil }
    return Date(timeIntervalSince1970: claims.exp)
  }

  // MARK: - Core send pipeline

  private func sendForData<Response>(
    _ endpoint: Endpoint<Response>,
    allowRetry: Bool
  ) async throws -> Data {
    var request = try buildURLRequest(for: endpoint)
    var generation: UInt64?
    if endpoint.requiresAuth {
      generation = await interceptor.sessionGeneration()
      let accessToken = try await interceptor.accessToken()
      request.setValue("Bearer \(accessToken)", forHTTPHeaderField: "Authorization")
    }

    let (data, response) = try await transport(request)
    guard let httpResponse = response as? HTTPURLResponse else {
      throw APIError.transport(
        URLError(.badServerResponse, userInfo: [NSLocalizedDescriptionKey: "non-HTTP response"])
      )
    }

    let status = httpResponse.statusCode
    if (200..<300).contains(status) { return data }

    if status == 401, let generation {
      if allowRetry {
        try await refreshOrInvalidate(generation: generation)
        return try await sendForData(endpoint, allowRetry: false)
      }
      // The freshly refreshed token was rejected too: the server revoked
      // the session. Terminal.
      await invalidateSession(ifGeneration: generation)
      throw APIError.unauthorized
    }

    // A driver approved mid-session still holds a token minted for the old
    // role; the driver guard answers 403 DRIVER_ROLE_CHANGED. The rotated
    // token carries the new role, so refresh through the same single-flight
    // path and retry once. A second DRIVER_ROLE_CHANGED falls through and
    // surfaces the envelope: a 403 is not an authentication failure, so it
    // never ends the session.
    if status == 403, allowRetry, let generation,
       isDriverRoleChanged(data) {
      try await refreshOrInvalidate(generation: generation)
      return try await sendForData(endpoint, allowRetry: false)
    }

    // Public endpoints (login, register, password reset) and every non-401
    // failure surface the server's envelope. A 401 here never touches the
    // stored session: a wrong password on the login screen is not a reason
    // to sign anyone out.
    if let envelope = try? decoder.decode(ErrorEnvelope.self, from: data) {
      throw APIError.server(status: status, envelope: envelope)
    }
    if status == 401 { throw APIError.unauthorized }
    throw APIError.unexpectedStatus(status: status, data: data)
  }

  private func transport(_ request: URLRequest) async throws -> (Data, URLResponse) {
    do {
      return try await session.data(for: request)
    } catch {
      throw APIError.transport(error)
    }
  }

  // MARK: - Refresh dance

  /// Runs the single-flight refresh. A terminal outcome (the refresh token
  /// was rejected or is missing) ends the session the request started in
  /// and rethrows; transport and 5xx failures rethrow without touching the
  /// session so a flaky network never signs anyone out.
  private func refreshOrInvalidate(generation: UInt64) async throws {
    do {
      try await performRefresh()
    } catch let error as APIError where Self.isTerminalAuthFailure(error) {
      await invalidateSession(ifGeneration: generation)
      throw error
    }
  }

  private static let driverRoleChangedCode = "DRIVER_ROLE_CHANGED"

  private func isDriverRoleChanged(_ data: Data) -> Bool {
    guard let envelope = try? decoder.decode(ErrorEnvelope.self, from: data) else { return false }
    return envelope.error.code == Self.driverRoleChangedCode
  }

  private static func isTerminalAuthFailure(_ error: APIError) -> Bool {
    switch error {
    case .unauthorized, .noRefreshToken: true
    case .transport, .server, .unexpectedStatus, .decoding, .configuration: false
    }
  }

  /// Clears the tokens if no newer session started since `generation`,
  /// and tells the app only when this call actually ended the session.
  private func invalidateSession(ifGeneration generation: UInt64) async {
    refreshTask?.cancel()
    refreshTask = nil
    if await interceptor.clearTokens(ifGeneration: generation) {
      await sessionEvents?.broadcast(.unauthorized)
    }
  }

  /// One refresh in flight at a time per actor instance. Concurrent
  /// callers await the same task and so learn the leader's real
  /// outcome — the previous flag-and-poll version let followers return
  /// on a *failed* refresh, retry with the stale token, and force a
  /// logout through the second-401 path.
  private func performRefresh() async throws {
    if let inFlight = refreshTask {
      try await inFlight.value
      return
    }
    let task = Task { try await refreshTokenPair() }
    refreshTask = task
    defer {
      // `endSession` may have dropped or replaced the task meanwhile; only
      // clear the slot while it still holds this one.
      if refreshTask == task { refreshTask = nil }
    }
    try await task.value
  }

  private func refreshTokenPair() async throws {
    let generation = await interceptor.sessionGeneration()
    guard let refreshToken = await interceptor.refreshToken() else {
      throw APIError.noRefreshToken
    }

    let body = RefreshRequestDTO(refreshToken: refreshToken)
    var request = URLRequest(url: baseURL.appending(path: "v1/auth/refresh"))
    request.httpMethod = "POST"
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.httpBody = try encoder.encode(body)

    let (data, response) = try await transport(request)
    guard let http = response as? HTTPURLResponse else {
      throw APIError.transport(URLError(.badServerResponse))
    }
    if http.statusCode == 401 {
      // The caller decides what this ends (see `refreshOrInvalidate`).
      throw APIError.unauthorized
    }
    guard (200..<300).contains(http.statusCode) else {
      if let envelope = try? decoder.decode(ErrorEnvelope.self, from: data) {
        throw APIError.server(status: http.statusCode, envelope: envelope)
      }
      throw APIError.unexpectedStatus(status: http.statusCode, data: data)
    }

    let refreshed = try decode(RefreshResponseDTO.self, from: data)
    // Sign-out (or a new sign-in) while this refresh was on the wire bumps
    // the generation, and the rotated pair belongs to a session that no
    // longer exists: drop it instead of writing it back to the keychain.
    if Task.isCancelled { throw APIError.unauthorized }
    let persisted = await interceptor.persistRefreshed(
      tokens: refreshed.tokens,
      ifGeneration: generation
    )
    guard persisted else { throw APIError.unauthorized }
  }

  // MARK: - Encoding

  private func buildURLRequest<Response>(for endpoint: Endpoint<Response>) throws -> URLRequest {
    var components = URLComponents(
      url: baseURL.appending(path: endpoint.path),
      resolvingAgainstBaseURL: false
    )
    if !endpoint.queryItems.isEmpty {
      components?.queryItems = endpoint.queryItems
    }
    guard let url = components?.url else {
      throw APIError.configuration("invalid URL for \(endpoint.path)")
    }
    var request = URLRequest(url: url)
    request.httpMethod = endpoint.method.rawValue
    for (header, value) in endpoint.headers {
      request.setValue(value, forHTTPHeaderField: header)
    }
    if let bodyEncodable = endpoint.body {
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
      request.httpBody = try bodyEncodable.encode(using: encoder)
    }
    return request
  }

  private func decode<T: Decodable>(_ type: T.Type, from data: Data) throws -> T {
    if T.self == Data.self, let data = data as? T { return data }
    // A 2xx with no body — HTTP 204, or a 202/200 that returns nothing — is a
    // success, not a decode failure. `EmptyResponse` is the canonical "no
    // content" type; synthesize it rather than feeding empty bytes to
    // JSONDecoder, which would throw on the empty input. Any other type
    // expecting a body still errors on an empty payload, which is correct.
    if data.isEmpty, T.self == EmptyResponse.self, let empty = EmptyResponse() as? T {
      return empty
    }
    do {
      return try decoder.decode(T.self, from: data)
    } catch {
      throw APIError.decoding(error)
    }
  }

  // MARK: - Coders

  private static func makeEncoder() -> JSONEncoder {
    let encoder = JSONEncoder()
    encoder.dateEncodingStrategy = .iso8601
    return encoder
  }

  private static func makeDecoder() -> JSONDecoder {
    let decoder = JSONDecoder()
    decoder.dateDecodingStrategy = .iso8601
    return decoder
  }
}

/// Subset of URLSession we depend on; tests substitute `URLProtocolMock`
/// to control transport behavior.
public protocol URLSessionProtocol: Sendable {
  func data(for request: URLRequest) async throws -> (Data, URLResponse)
}

extension URLSession: URLSessionProtocol {}
