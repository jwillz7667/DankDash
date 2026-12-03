import Foundation

/// Orders endpoint catalog. Two endpoints — list (paginated, filterable)
/// and detail (order + events + optional driver). Both require auth and
/// are scoped to the caller by RLS.
public enum OrdersEndpoints {
  /// `GET /v1/orders[?status=&limit=&cursor=]`. Cursor pagination keyed
  /// on `(placedAt, id)` so concurrent inserts don't shift the page
  /// window. `status` is one of `active|completed|all`; the server
  /// maps `active` to "not in a terminal state" so the iOS reducer
  /// doesn't need to keep the 19-state enum in sync with that bucket.
  public static func listOrders(
    status: String? = nil,
    limit: Int? = nil,
    cursor: String? = nil
  ) -> Endpoint<OrderListResponseDTO> {
    var query: [URLQueryItem] = []
    if let status {
      query.append(URLQueryItem(name: "status", value: status))
    }
    if let limit {
      query.append(URLQueryItem(name: "limit", value: String(limit)))
    }
    if let cursor {
      query.append(URLQueryItem(name: "cursor", value: cursor))
    }
    return Endpoint(
      method: .GET,
      path: "v1/orders",
      queryItems: query,
      requiresAuth: true
    )
  }

  /// `GET /v1/orders/:id`. Returns the single-screen refresh shape
  /// (`{ order, events, driver? }`) used by the tracking screen on
  /// `onAppear` and as the polling fallback when the realtime socket
  /// drops for >15s.
  public static func getOrder(id: UUID) -> Endpoint<OrderDetailResponseDTO> {
    Endpoint(
      method: .GET,
      path: "v1/orders/\(id.uuidString.lowercased())",
      requiresAuth: true
    )
  }

  /// `POST /v1/orders/:id/cancel`. Customer cancel; the order machine
  /// only accepts `CUSTOMER_CANCEL` from `placed` (before the dispensary
  /// accepts), so any later state answers 422. Returns the transition
  /// (`{ id, status, statusChangedAt }`).
  public static func cancelOrder(
    id: UUID,
    body: CancelOrderRequestDTO
  ) -> Endpoint<OrderTransitionResponseDTO> {
    Endpoint(
      method: .POST,
      path: "v1/orders/\(id.uuidString.lowercased())/cancel",
      body: AnyEncodableBody(body),
      requiresAuth: true
    )
  }

  /// `POST /v1/orders/:id/rate`. Post-delivery rating; allowed only when
  /// the order is `delivered` or `disputed` (the server rejects others).
  /// Returns the full order projection (with `ratedAt` stamped), so the
  /// tracking reducer can refresh its order slice from the response.
  public static func rateOrder(
    id: UUID,
    body: OrderRatingRequestDTO
  ) -> Endpoint<OrderResponseDTO> {
    Endpoint(
      method: .POST,
      path: "v1/orders/\(id.uuidString.lowercased())/rate",
      body: AnyEncodableBody(body),
      requiresAuth: true
    )
  }

  /// `POST /v1/orders/:id/dispute`. Opens a dispute on a delivered order
  /// within the server's reporting window. Returns the created dispute in a
  /// `{ dispute }` envelope; the order transitions to `disputed` server-side.
  public static func openDispute(
    id: UUID,
    body: OpenDisputeRequestDTO
  ) -> Endpoint<DisputeEnvelopeDTO> {
    Endpoint(
      method: .POST,
      path: "v1/orders/\(id.uuidString.lowercased())/dispute",
      body: AnyEncodableBody(body),
      requiresAuth: true
    )
  }

  /// `GET /v1/orders/:id/dispute`. Reads the order's dispute; the server
  /// 404s when none exists (the client maps that to `nil`).
  public static func getDispute(id: UUID) -> Endpoint<DisputeEnvelopeDTO> {
    Endpoint(
      method: .GET,
      path: "v1/orders/\(id.uuidString.lowercased())/dispute",
      requiresAuth: true
    )
  }
}
