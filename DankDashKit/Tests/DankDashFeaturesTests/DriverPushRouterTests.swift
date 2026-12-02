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

  func test_nonOfferPush_isNotRouted() {
    XCTAssertNil(DriverPushRouter.deepLink(from: ["type": "order.status", "orderId": UUID().uuidString]))
    XCTAssertNil(DriverPushRouter.deepLink(from: ["orderId": UUID().uuidString]))
  }

  func test_foreignOrMalformedLinks_areIgnored() {
    XCTAssertNil(DriverPushRouter.deepLink(from: ["deepLink": "https://evil.example/offer/x"]))
    XCTAssertNil(DriverPushRouter.deepLink(from: ["type": "offer", "orderId": "not-a-uuid"]))
  }
}
