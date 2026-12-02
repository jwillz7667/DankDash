/**
 * Delivery geofence rule.
 *
 * The delivery address must fall inside the dispensary's licensed
 * delivery polygon. The engine-local ray-casting check in `../geo.ts`
 * always runs so the rule works DB-free (iOS preview, tests). On the
 * server, checkout also asks PostGIS (`ST_Contains`) inside its
 * transaction and passes the answer as `ctx.deliveryGeofence`; the rule
 * then passes only when both agree the point is inside, so an edge case
 * where the two algorithms differ fails closed. Both answers are written
 * to `details` so the snapshot shows what was evaluated.
 *
 * Interstate addresses (WI, IA, SD, ND, …) fail by virtue of being
 * outside every MN dispensary's polygon. The API additionally refuses to
 * store an address whose server-side geocode is outside Minnesota.
 */
import { pointInPolygon } from '../geo.js';
import type { EvaluationContext, RuleResult } from '../types.js';

export function checkGeofence(ctx: EvaluationContext): RuleResult {
  const point = ctx.deliveryLocation;
  const rayCastInside = pointInPolygon(point, ctx.dispensary.deliveryPolygon);
  const deliveryLocation = { latitude: point.latitude, longitude: point.longitude };
  const db = ctx.deliveryGeofence;
  if (db === undefined) {
    return {
      rule: 'delivery_geofence',
      passed: rayCastInside,
      details: { deliveryLocation },
    };
  }
  return {
    rule: 'delivery_geofence',
    passed: db.insidePolygon && rayCastInside,
    details: {
      deliveryLocation,
      method: db.source,
      databaseInside: db.insidePolygon,
      rayCastInside,
    },
  };
}
