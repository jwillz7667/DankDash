import XCTest
import DankDashFeatures

/// M-20: the driver app now routes tapped pushes. The router turns the
/// APNs custom data into the same deep link a URL open produces.
final class DriverPushRouterTests: XCTestCase {
  func test_explicitDeepLink_isUsedVerbatim() {
    let id = UUID()
    let link = "dankdasher://offer/\(id.uuidString.lowercased())"
    let url = DriverPushRouter.deepLink(from: ["deepLink": link])
    XCTAssertEqual(url?.absoluteString, link)
  }

  func test_offerTypeWithOrderId_buildsOfferLink() {
    let id = UUID()
    let url = DriverPushRouter.deepLink(from: ["type": "dispatch.offer", "orderId": id.uuidString])
    XCTAssertEqual(url.flatMap(DriverDeepLinkRouter.route), .offer(orderId: id))
  }

  /// The exact payload pinned in the remediation contracts doc (Push
  /// tokens), as APNs hands it over with `aps` alongside the custom keys.
  func test_contractOfferPayload_routesToOfferAcceptStep() {
    let orderId = UUID()
    let userInfo: [AnyHashable: Any] = [
      "aps": ["alert": ["title": "New delivery offer", "body": "2.4 mi"], "sound": "default"],
      "type": "dispatch.offer",
      "orderId": orderId.uuidString.lowercased(),
      "offerId": UUID().uuidString.lowercased(),
      "deepLink": "dankdasher://offer/\(orderId.uuidString.lowercased())",
    ]
    let url = DriverPushRouter.deepLink(from: userInfo)
    XCTAssertEqual(url.flatMap(DriverDeepLinkRouter.route), .offer(orderId: orderId))
  }

  func test_nonOfferPush_isNotRouted() {
    XCTAssertNil(DriverPushRouter.deepLink(from: ["type": "order.status", "orderId": UUID().uuidString]))
    XCTAssertNil(DriverPushRouter.deepLink(from: ["orderId": UUID().uuidString]))
  }

  func test_foreignOrMalformedLinks_areIgnored() {
    XCTAssertNil(DriverPushRouter.deepLink(from: ["deepLink": "https://evil.example/offer/x"]))
    XCTAssertNil(DriverPushRouter.deepLink(from: ["type": "offer", "orderId": "not-a-uuid"]))
  }
}
