import Foundation

/// Which server-supplied URLs the app may hand to `SFSafariViewController`
/// (checkout handoff, Aeropay bank link, Persona KYC).
///
/// `SFSafariViewController` raises an Objective-C exception (a crash) for
/// any scheme other than http/https, and a URL pointing at an unexpected
/// host would put a third-party page inside the app's trusted sheet. Every
/// such URL is checked here before it reaches the domain layer:
///
///   - the scheme must be `https`; plain `http` is accepted only for a
///     loopback host and only when ``allowsLoopbackHTTP`` is on (Debug
///     builds talking to a local checkout-web);
///   - the host must equal one of ``allowedHosts`` or be a subdomain of
///     one. `nil` means "any host" (scheme check only).
public struct ExternalURLPolicy: Sendable, Equatable {
  public let allowedHosts: [String]?
  public let allowsLoopbackHTTP: Bool

  public init(allowedHosts: [String]?, allowsLoopbackHTTP: Bool = false) {
    self.allowedHosts = allowedHosts?.map { $0.lowercased() }
    self.allowsLoopbackHTTP = allowsLoopbackHTTP
  }

  /// https to any host. The default for DTO projections; production
  /// bindings pass a host-restricted policy.
  public static let httpsOnly = ExternalURLPolicy(allowedHosts: nil)

  private static let loopbackHosts: Set<String> = ["localhost", "127.0.0.1", "::1"]

  /// The parsed URL when `raw` passes the policy, otherwise `nil`.
  public func validate(_ raw: String) -> URL? {
    guard let url = URL(string: raw), allows(url) else { return nil }
    return url
  }

  public func allows(_ url: URL) -> Bool {
    guard let scheme = url.scheme?.lowercased(),
          let host = url.host?.lowercased(), !host.isEmpty
    else { return false }
    switch scheme {
    case "https":
      break
    case "http":
      guard allowsLoopbackHTTP, Self.loopbackHosts.contains(host) else { return false }
    default:
      return false
    }
    guard let allowedHosts else { return true }
    return allowedHosts.contains { allowed in
      host == allowed || host.hasSuffix("." + allowed)
    }
  }
}
