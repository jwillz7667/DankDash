import Foundation
import DankDashNetwork

/// Per-build host configuration for both apps.
///
/// The values come from `DankDash/Config/{Debug,Release}.xcconfig` (the
/// driver app includes the same files) through `$(VAR)` entries in each
/// `Info.plist`, so a Debug build talks to the local stack and a Release
/// build to production. There is no compiled-in fallback: a missing or
/// malformed key is a build defect and stops the app at launch rather
/// than silently sending a Debug build's traffic to production.
public struct AppConfiguration: Sendable, Equatable {
  public let apiBaseURL: URL
  public let realtimeBaseURL: URL
  /// Base of the consumer checkout web app; its host is the only one the
  /// checkout handoff may open.
  public let checkoutBaseURL: URL
  /// Where Aeropay sends the browser after the hosted bank-link flow.
  public let paymentLinkReturnURL: URL
  /// `nil` when the build has no CDN; views fall back to placeholders.
  public let cdnBaseURL: URL?
  public let aeropayHosts: [String]
  public let personaHosts: [String]
  /// Plain http to loopback hosts (Debug only).
  public let allowsLoopbackHTTP: Bool

  public enum Key {
    public static let apiBaseURL = "DANKDASH_API_BASE_URL"
    public static let realtimeBaseURL = "DANKDASH_REALTIME_BASE_URL"
    public static let checkoutBaseURL = "DANKDASH_CHECKOUT_BASE_URL"
    public static let paymentLinkReturnURL = "DANKDASH_PAYMENT_LINK_RETURN_URL"
    public static let cdnBaseURL = "DANKDASH_CDN_BASE_URL"
    public static let aeropayHosts = "DANKDASH_AEROPAY_HOSTS"
    public static let personaHosts = "DANKDASH_PERSONA_HOSTS"
    public static let allowLoopbackHTTP = "DANKDASH_ALLOW_LOOPBACK_HTTP"
  }

  /// Reads the configuration from an Info.plist dictionary.
  public static func load(from info: [String: Any]) throws -> AppConfiguration {
    let allowsLoopbackHTTP = try string(Key.allowLoopbackHTTP, in: info).uppercased() == "YES"
    let schemePolicy = ExternalURLPolicy(allowedHosts: nil, allowsLoopbackHTTP: allowsLoopbackHTTP)

    func url(_ key: String) throws -> URL {
      let raw = try string(key, in: info)
      guard let url = schemePolicy.validate(raw) else {
        throw AppConfigurationError.invalidValue(key: key, value: raw)
      }
      return url
    }

    let cdnRaw = (info[Key.cdnBaseURL] as? String)?.trimmingCharacters(in: .whitespaces) ?? ""
    let cdn: URL?
    if cdnRaw.isEmpty {
      cdn = nil
    } else if let parsed = ExternalURLPolicy.httpsOnly.validate(cdnRaw) {
      cdn = parsed
    } else {
      throw AppConfigurationError.invalidValue(key: Key.cdnBaseURL, value: cdnRaw)
    }

    let apiBaseURL = try url(Key.apiBaseURL)
    let realtimeBaseURL = try url(Key.realtimeBaseURL)
    let checkoutBaseURL = try url(Key.checkoutBaseURL)
    let paymentLinkReturnURL = try url(Key.paymentLinkReturnURL)
    let aeropayHosts = try hosts(Key.aeropayHosts, in: info)
    let personaHosts = try hosts(Key.personaHosts, in: info)
    return AppConfiguration(
      apiBaseURL: apiBaseURL,
      realtimeBaseURL: realtimeBaseURL,
      checkoutBaseURL: checkoutBaseURL,
      paymentLinkReturnURL: paymentLinkReturnURL,
      cdnBaseURL: cdn,
      aeropayHosts: aeropayHosts,
      personaHosts: personaHosts,
      allowsLoopbackHTTP: allowsLoopbackHTTP
    )
  }

  /// The checkout handoff may only open the configured checkout host.
  public var checkoutURLPolicy: ExternalURLPolicy {
    ExternalURLPolicy(
      allowedHosts: checkoutBaseURL.host.map { [$0] } ?? [],
      allowsLoopbackHTTP: allowsLoopbackHTTP
    )
  }

  /// Aeropay hosted bank-link pages (consumer and driver). Always https.
  public var aeropayURLPolicy: ExternalURLPolicy {
    ExternalURLPolicy(allowedHosts: aeropayHosts)
  }

  /// Persona hosted KYC pages. Always https.
  public var personaURLPolicy: ExternalURLPolicy {
    ExternalURLPolicy(allowedHosts: personaHosts)
  }

  private static func string(_ key: String, in info: [String: Any]) throws -> String {
    guard let raw = info[key] as? String else {
      throw AppConfigurationError.missing(key: key)
    }
    let value = raw.trimmingCharacters(in: .whitespaces)
    // An unexpanded `$(VAR)` means the xcconfig is not attached to the
    // build configuration.
    guard !value.isEmpty, !value.hasPrefix("$(") else {
      throw AppConfigurationError.missing(key: key)
    }
    return value
  }

  private static func hosts(_ key: String, in info: [String: Any]) throws -> [String] {
    let hosts = try string(key, in: info)
      .split(whereSeparator: { $0 == "," || $0 == " " })
      .map { $0.lowercased() }
      .filter { !$0.isEmpty }
    guard !hosts.isEmpty else { throw AppConfigurationError.missing(key: key) }
    return hosts
  }
}

public enum AppConfigurationError: Error, Sendable, Equatable {
  case missing(key: String)
  case invalidValue(key: String, value: String)
}
