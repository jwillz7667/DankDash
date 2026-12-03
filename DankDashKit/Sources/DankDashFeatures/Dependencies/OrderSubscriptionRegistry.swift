import Foundation

/// Subscribers to per-order realtime events, keyed by a token minted per
/// subscription rather than by order id.
///
/// Keying by order id meant a second subscription for the same order (the
/// tracking screen re-appearing, or a resubscribe after a stream error)
/// replaced the first entry, and the first stream's termination handler
/// then removed the *new* entry, freezing live tracking. With per-token
/// keys a stale termination can only ever remove its own subscription.
///
/// Generic over the stored value so the bookkeeping is testable without
/// SocketIO or real continuations.
struct OrderSubscriptionRegistry<Value> {
  private struct Entry {
    let orderId: UUID
    let value: Value
  }

  private var entries: [UUID: Entry] = [:]

  var isEmpty: Bool { entries.isEmpty }
  var count: Int { entries.count }

  mutating func insert(token: UUID, orderId: UUID, value: Value) {
    entries[token] = Entry(orderId: orderId, value: value)
  }

  /// Removes one subscription. Returns its value, or nil if the token was
  /// already gone.
  @discardableResult
  mutating func remove(token: UUID) -> Value? {
    entries.removeValue(forKey: token)?.value
  }

  /// Removes every subscription for `orderId` and returns their values.
  mutating func removeAll(orderId: UUID) -> [Value] {
    let tokens = entries.filter { $0.value.orderId == orderId }.map(\.key)
    return tokens.compactMap { entries.removeValue(forKey: $0)?.value }
  }

  /// Removes and returns every subscription.
  mutating func removeAll() -> [Value] {
    let values = entries.values.map(\.value)
    entries.removeAll()
    return values
  }

  /// Values subscribed to `orderId`.
  func values(for orderId: UUID) -> [Value] {
    entries.values.filter { $0.orderId == orderId }.map(\.value)
  }
}
