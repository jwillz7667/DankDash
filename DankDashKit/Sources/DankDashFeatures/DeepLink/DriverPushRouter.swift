import Foundation

/// Maps a tapped driver push to the `dankdasher://` deep link the root
/// reducer already understands, so a push and a URL open take the same
/// path (``DriverRootFeature/Action/deepLinkReceived(_:)``).
///
/// The server contract is pinned in
/// `docs/audits/2026-12-02-remediation-contracts.md` (Push tokens):
/// `{ type: "dispatch.offer", orderId, offerId, deepLink: "dankdasher://offer/<orderId>" }`.
///
/// Accepted payload shapes (APNs custom data is a flat string map):
///
///   - `deepLink` (or `url`): a full `dankdasher://...` URL the router
///     parses. Anything the router rejects is ignored.
///   - `orderId` plus a `type` / `kind` / `category` that names a dispatch
///     offer (`dispatch.offer`, `dispatch_offer`, `offer`, `offer.new`):
///     rebuilt as `dankdasher://offer/<orderId>`.
///
/// Every other payload returns `nil`: the tap just opens the app.
public enum DriverPushRouter {
  static let offerTypes: Set<String> = ["dispatch.offer", "dispatch_offer", "offer", "offer.new"]

  public static func deepLink(from userInfo: [AnyHashable: Any]) -> URL? {
    for key in ["deepLink", "url"] {
      if let raw = userInfo[key] as? String,
         let url = URL(string: raw),
         DriverDeepLinkRouter.route(url) != nil {
        return url
      }
    }
    let type = ["type", "kind", "category"]
      .lazy
      .compactMap { userInfo[$0] as? String }
      .first
      .map { $0.lowercased() }
    guard let type, offerTypes.contains(type),
          let rawOrderId = userInfo["orderId"] as? String,
          let orderId = UUID(uuidString: rawOrderId) else {
      return nil
    }
    var components = URLComponents()
    components.scheme = DriverDeepLinkRouter.scheme
    components.host = "offer"
    components.path = "/\(orderId.uuidString.lowercased())"
    return components.url
  }
}
