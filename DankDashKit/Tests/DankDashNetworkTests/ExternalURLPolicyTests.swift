import XCTest
@testable import DankDashNetwork

/// L-23: server-supplied URLs reach `SFSafariViewController`, which crashes
/// on any non-http(s) scheme. The policy rejects them up front and pins
/// the host.
final class ExternalURLPolicyTests: XCTestCase {
  func test_httpsOnly_rejectsOtherSchemes() {
    let policy = ExternalURLPolicy.httpsOnly
    XCTAssertNotNil(policy.validate("https://link.aeropay.com/session/1"))
    XCTAssertNil(policy.validate("http://link.aeropay.com/session/1"))
    XCTAssertNil(policy.validate("javascript:alert(1)"))
    XCTAssertNil(policy.validate("dankdash://order/complete"))
    XCTAssertNil(policy.validate("file:///etc/passwd"))
    XCTAssertNil(policy.validate("/relative/path"))
    XCTAssertNil(policy.validate(""))
  }

  func test_allowedHosts_acceptExactHostAndSubdomainsOnly() {
    let policy = ExternalURLPolicy(allowedHosts: ["aeropay.com"])
    XCTAssertNotNil(policy.validate("https://aeropay.com/x"))
    XCTAssertNotNil(policy.validate("https://link.aeropay.com/x"))
    XCTAssertNotNil(policy.validate("https://LINK.AEROPAY.COM/x"))
    XCTAssertNil(policy.validate("https://evilaeropay.com/x"), "suffix match must be on a label boundary")
    XCTAssertNil(policy.validate("https://aeropay.com.evil.example/x"))
  }

  func test_loopbackHTTP_onlyWhenEnabledAndOnlyForLoopback() {
    let debug = ExternalURLPolicy(allowedHosts: ["localhost"], allowsLoopbackHTTP: true)
    XCTAssertNotNil(debug.validate("http://localhost:3002/checkout?handoff=x"))
    XCTAssertNil(debug.validate("http://app.dankdash.com/checkout"))

    let release = ExternalURLPolicy(allowedHosts: ["localhost"])
    XCTAssertNil(release.validate("http://localhost:3002/checkout?handoff=x"))
  }

  func test_handoffProjection_rejectsUnexpectedHost() {
    let dto = CheckoutHandoffResponseDTO(
      handoffToken: "tk",
      exchangeUrl: "https://phish.example/checkout?handoff=tk",
      expiresAt: "2026-05-20T13:00:00.000Z"
    )
    XCTAssertNil(dto.toDomain(policy: ExternalURLPolicy(allowedHosts: ["app.dankdash.com"])))
    XCTAssertNotNil(dto.toDomain(policy: .httpsOnly))
  }
}
