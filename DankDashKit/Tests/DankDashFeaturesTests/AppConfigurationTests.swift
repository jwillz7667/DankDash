import XCTest
import DankDashNetwork
@testable import DankDashFeatures

/// L-22: hosts come from the per-configuration xcconfig through Info.plist;
/// nothing is compiled in, and a misconfigured build fails at launch.
final class AppConfigurationTests: XCTestCase {
  private let release: [String: Any] = [
    "DANKDASH_API_BASE_URL": "https://dankdashapi-production.up.railway.app",
    "DANKDASH_REALTIME_BASE_URL": "https://dankdashrealtime-production.up.railway.app",
    "DANKDASH_CHECKOUT_BASE_URL": "https://app.dankdash.com/checkout",
    "DANKDASH_PAYMENT_LINK_RETURN_URL": "https://app.dankdash.com/payment-methods/linked",
    "DANKDASH_CDN_BASE_URL": "https://cdn.dankdash.business",
    "DANKDASH_AEROPAY_HOSTS": "aeropay.com",
    "DANKDASH_PERSONA_HOSTS": "withpersona.com",
    "DANKDASH_ALLOW_LOOPBACK_HTTP": "NO",
  ]

  private var debug: [String: Any] {
    var info = release
    info["DANKDASH_API_BASE_URL"] = "http://localhost:3000"
    info["DANKDASH_REALTIME_BASE_URL"] = "http://localhost:4000"
    info["DANKDASH_CHECKOUT_BASE_URL"] = "http://localhost:3002/checkout"
    info["DANKDASH_PAYMENT_LINK_RETURN_URL"] = "http://localhost:3002/payment-methods/linked"
    info["DANKDASH_ALLOW_LOOPBACK_HTTP"] = "YES"
    return info
  }

  func test_release_loadsProductionHostsAndPolicies() throws {
    let config = try AppConfiguration.load(from: release)
    XCTAssertEqual(config.apiBaseURL.host, "dankdashapi-production.up.railway.app")
    XCTAssertEqual(config.cdnBaseURL?.host, "cdn.dankdash.business")
    XCTAssertFalse(config.allowsLoopbackHTTP)
    XCTAssertNotNil(config.checkoutURLPolicy.validate("https://app.dankdash.com/checkout?handoff=x"))
    XCTAssertNil(config.checkoutURLPolicy.validate("https://evil.example/checkout?handoff=x"))
    XCTAssertNotNil(config.aeropayURLPolicy.validate("https://link.aeropay.com/session/1"))
    XCTAssertNotNil(config.personaURLPolicy.validate("https://withpersona.com/verify?inquiry-id=x"))
  }

  func test_debug_pointsAtLocalStack() throws {
    let config = try AppConfiguration.load(from: debug)
    XCTAssertEqual(config.apiBaseURL.absoluteString, "http://localhost:3000")
    XCTAssertTrue(config.allowsLoopbackHTTP)
    XCTAssertNotNil(config.checkoutURLPolicy.validate("http://localhost:3002/checkout?handoff=x"))
  }

  func test_release_rejectsPlainHTTP() {
    var info = release
    info["DANKDASH_API_BASE_URL"] = "http://localhost:3000"
    XCTAssertThrowsError(try AppConfiguration.load(from: info)) { error in
      XCTAssertEqual(
        error as? AppConfigurationError,
        .invalidValue(key: "DANKDASH_API_BASE_URL", value: "http://localhost:3000")
      )
    }
  }

  func test_unexpandedBuildSetting_isReportedMissing() {
    var info = release
    info["DANKDASH_API_BASE_URL"] = "$(DANKDASH_API_BASE_URL)"
    XCTAssertThrowsError(try AppConfiguration.load(from: info)) { error in
      XCTAssertEqual(error as? AppConfigurationError, .missing(key: "DANKDASH_API_BASE_URL"))
    }
  }

  func test_emptyCDN_meansNoCDN() throws {
    var info = release
    info["DANKDASH_CDN_BASE_URL"] = ""
    XCTAssertNil(try AppConfiguration.load(from: info).cdnBaseURL)
  }
}
