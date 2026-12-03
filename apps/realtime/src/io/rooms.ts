/**
 * Room-name conventions — all writes to socket.io rooms go through these
 * helpers so the broadcast routing (streams/router.ts) and the join
 * handlers (namespaces/*.ts) cannot drift apart.
 *
 * The strings are public protocol: changing one is a breaking change for
 * any client that joins explicitly. As of Phase 9 the only explicit join
 * is the auto-join performed by the namespace handler — but the iOS
 * apps and the vendor portal both know these names, so treat them with
 * the care normally reserved for HTTP routes.
 */

export function userRoom(userId: string): string {
  return `user:${userId}`;
}

export function dispensaryRoom(dispensaryId: string): string {
  return `dispensary:${dispensaryId}`;
}

export function driverRoom(driverId: string): string {
  return `driver:${driverId}`;
}

/**
 * Every socket joins the room of the session (`sid`) it authenticated with,
 * so a `session_revoked` control message can disconnect exactly those
 * sockets (M-6). Server-internal: clients never join it explicitly.
 */
export function sessionRoom(sessionId: string): string {
  return `session:${sessionId}`;
}

/**
 * A vendor socket joins one member room per dispensary it serves, so a
 * `staff_removed` control message can drop that member's sockets for that
 * dispensary. Server-internal.
 */
export function vendorMemberRoom(dispensaryId: string, userId: string): string {
  return `vendor-member:${dispensaryId}:${userId}`;
}
