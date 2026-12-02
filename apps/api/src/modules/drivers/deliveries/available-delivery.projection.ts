/**
 * `AvailableDeliveryRow` (DB) → `AvailableDelivery` (wire) projection.
 *
 * Single source of truth for open-pool delivery serialisation. The repo
 * returns the pickup/dropoff coordinates as flat lat/lng numbers and the
 * `awaitingDriverAt` as a `Date`; the wire shape nests the coordinates
 * under `pickup`/`dropoff` (so the iOS client decodes a `Coordinate`
 * value type directly) and renders the timestamp as an ISO-8601 string.
 */
import { type AvailableDeliveryRow } from '@dankdash/db';
import { blurCoordinate } from '../driver-eligibility.js';
import { type AvailableDelivery } from './dto/index.js';

export function projectAvailableDelivery(row: AvailableDeliveryRow): AvailableDelivery {
  return {
    orderId: row.orderId,
    shortCode: row.shortCode,
    dispensaryId: row.dispensaryId,
    pickupName: row.pickupName,
    pickup: { lat: row.pickupLat, lng: row.pickupLng },
    // The board is visible to every in-range online driver before anyone
    // is assigned: the drop-off is blurred to ~1 km (audit L-1). The exact
    // address reaches only the assigned driver, via the order detail.
    dropoff: { lat: blurCoordinate(row.dropoffLat), lng: blurCoordinate(row.dropoffLng) },
    tipCents: row.tipCents,
    totalCents: row.totalCents,
    distanceMeters: row.distanceMeters,
    awaitingDriverAt: row.awaitingDriverAt === null ? null : row.awaitingDriverAt.toISOString(),
  };
}
