/**
 * Location pings and orders name the driver with DIFFERENT ids (audit
 * 2026-12-02 M-15):
 *
 *   - the realtime ping payload carries `drivers.id` (the driver profile
 *     row the socket authenticated as);
 *   - `orders.driver_id` references `users.id` (the driver's identity).
 *
 * Comparing them directly never matches, so the geofence and ETA observers
 * silently skipped every ping. This resolves the ping's `drivers.id` to its
 * `users.id` before the comparison. A ping for an unknown driver row never
 * matches (fail closed: no auto-arrival, no ETA broadcast).
 */
export interface DriverUserLookup {
  findById(id: string): Promise<{ readonly userId: string } | null>;
}

export async function pingDriverOwnsOrder(
  drivers: DriverUserLookup,
  pingDriverId: string,
  orderDriverUserId: string | null,
): Promise<boolean> {
  if (orderDriverUserId === null) return false;
  const driver = await drivers.findById(pingDriverId);
  return driver !== null && driver.userId === orderDriverUserId;
}
