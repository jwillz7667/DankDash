/**
 * Domain types for the compliance engine.
 *
 * Shapes here are framework-free — no NestJS, no Drizzle, no HTTP. The
 * engine accepts a plain `EvaluationContext` value and returns a plain
 * `ComplianceEvaluation`; how the API or workers obtain that context is
 * not this package's concern.
 *
 * Weight and THC quantities used during evaluation are `Decimal` for exact
 * arithmetic — the cart-math layer aggregates them, the rules compare them
 * against the constants. The persisted snapshot (`ComplianceEvaluation`)
 * exposes plain `number` values because it lives in `orders.compliance_check_payload`
 * as JSONB and downstream consumers (auditors, the iOS receipt view) only
 * read those numbers, never re-aggregate them.
 */
import type { CalendarDateInput } from './calendar.js';
import type { DispensaryHours } from '@dankdash/dispensaries';
import type { Decimal } from 'decimal.js';
import type { Polygon } from 'geojson';

// ---------------------------------------------------------------------------
// Cart lines
// ---------------------------------------------------------------------------

/**
 * Product categories recognized by the engine. Mirrors the
 * `product_type` enum in `docs/spec/schema.sql`. Category aggregation
 * (e.g. vape carts roll into the concentrate cap) is defined in
 * `cart-math.ts`.
 *
 * Three product types are exempt from potency caps:
 *   - `topical` — non-ingestible
 *   - `accessory` — non-cannabis (papers, pipes)
 *   - `seed` / `clone` — agricultural; covered by separate horticultural
 *     rules outside the per-transaction limit framework.
 */
export type ProductType =
  | 'flower'
  | 'preroll'
  | 'infused_preroll'
  | 'vape'
  | 'edible'
  | 'beverage'
  | 'concentrate'
  | 'tincture'
  | 'topical'
  | 'accessory'
  | 'seed'
  | 'clone';

/**
 * A single line in the cart being evaluated. `id` is the catalog SKU or
 * cart-item id — included so rule failures can name the offending line in
 * their `details` payload, which lets the iOS client highlight it.
 *
 * `thcMgPerServing` and `servingCount` are present (nullable) on every
 * line because beverage validation reads them. For non-beverage products
 * they are null. A null on a beverage line is a data-integrity failure
 * and the product-provenance rule fails closed on it.
 */
export interface CartLine {
  readonly id: string;
  readonly productType: ProductType;
  readonly quantity: number;
  readonly weightGramsPerUnit: Decimal;
  readonly thcMgPerUnit: Decimal;
  readonly thcMgPerServing: Decimal | null;
  readonly servingCount: number | null;
}

// ---------------------------------------------------------------------------
// Hours of operation
// ---------------------------------------------------------------------------

/**
 * Hours-of-operation types live in `@dankdash/dispensaries` — the same
 * package owns the arithmetic that the sale-hours rule and the listings
 * surface both call. Re-exported here so external consumers of the
 * compliance public surface (notably the iOS preview client) can keep
 * importing `DispensaryHours` from `@dankdash/compliance`.
 */
export type { DayHours, DispensaryHours, Weekday } from '@dankdash/dispensaries';

// ---------------------------------------------------------------------------
// Cart totals — used internally by rules; converted to plain numbers in
// the persisted snapshot.
// ---------------------------------------------------------------------------

export interface CartTotals {
  readonly flowerGrams: Decimal;
  readonly concentrateGrams: Decimal;
  readonly edibleThcMg: Decimal;
}

// ---------------------------------------------------------------------------
// Evaluation context — input to evaluateCart()
// ---------------------------------------------------------------------------

export interface EvaluationUser {
  readonly id: string;
  /**
   * Calendar date of birth (Postgres `date`). Either the `YYYY-MM-DD` string
   * or a `Date` whose UTC calendar fields carry the date (what
   * `new Date('YYYY-MM-DD')` produces). Compared on the dispensary's
   * calendar — see `calendar.ts`.
   */
  readonly dateOfBirth: CalendarDateInput | null;
  readonly kycVerifiedAt: Date | null;
}

export interface EvaluationDispensary {
  readonly id: string;
  /**
   * Calendar expiry date of the MN OCM license (Postgres `date`), same
   * encodings as `EvaluationUser.dateOfBirth`. The license is invalid from
   * 00:00 on this date in `timezone`.
   */
  readonly licenseExpiresAt: CalendarDateInput;
  readonly hoursJson: DispensaryHours;
  readonly deliveryPolygon: Polygon;
  readonly timezone: string;
}

export interface EvaluationLocation {
  readonly latitude: number;
  readonly longitude: number;
}

/**
 * Authoritative geofence answer computed by the database (PostGIS
 * `ST_Contains(delivery_polygon, point)`) inside the server's checkout
 * transaction. See {@link EvaluationContext.deliveryGeofence}.
 */
export interface DeliveryGeofenceResult {
  readonly insidePolygon: boolean;
  readonly source: 'postgis';
}

export interface EvaluationContext {
  readonly user: EvaluationUser;
  readonly dispensary: EvaluationDispensary;
  readonly deliveryLocation: EvaluationLocation;
  /**
   * Server-side geofence result. When present, the geofence rule requires
   * BOTH this database answer and the engine's own ray-casting check to
   * place the address inside the polygon (fail closed if they disagree on
   * an edge), and records both in the rule details for the audit snapshot.
   * Omitted on DB-free callers (iOS preview, unit tests), where the engine's
   * ray-casting result alone decides.
   */
  readonly deliveryGeofence?: DeliveryGeofenceResult;
  readonly cart: readonly CartLine[];
  /**
   * Injected for testability and to lock the wall-clock used across rules
   * within a single evaluation. When omitted, the engine reads `new Date()`
   * once at the top of `evaluateCart`.
   */
  readonly now?: Date;
  /**
   * Future-dated ("schedule for later") fulfillment target. When present:
   *
   *   - sale hours (Minn. Stat. § 342.27, subd. (d)) must hold at BOTH `now`
   *     (placement, when the customer is charged; the spec calls hours an
   *     order-creation guard) AND `scheduledFor` (the transfer). A 3 AM
   *     order for a 10 AM delivery fails, as does a noon order for 3 AM;
   *   - dispensary license validity is checked at `scheduledFor` (validity
   *     at the later instant implies validity at the earlier one).
   *
   * Identity rules (age, KYC), place (geofence), and cart-quantity limits
   * stay pinned to `now` — those must hold at the moment of the transaction
   * regardless of when it is fulfilled, and evaluating age at `now` is the
   * stricter, fail-safe choice (the mandatory ID scan at handoff re-gates
   * age at delivery). Omitted (the default) = ASAP: every rule sees `now`.
   */
  readonly scheduledFor?: Date;
}

// ---------------------------------------------------------------------------
// Rule results
// ---------------------------------------------------------------------------

export type RuleId =
  | 'age'
  | 'kyc'
  | 'dispensary_license'
  | 'hours'
  | 'delivery_geofence'
  | 'per_transaction_limit'
  | 'product_provenance'
  /**
   * Sentinel emitted by `evaluateCart` when an internal exception escapes a
   * rule. Never produced by an individual rule — its presence in a snapshot
   * means the engine itself failed and the cart was rejected fail-closed.
   */
  | 'evaluation';

/**
 * Structured detail map attached to each rule result. Always JSON-serializable
 * — the whole evaluation gets persisted to `orders.compliance_check_payload`
 * as JSONB. Rules MUST NOT put `Decimal`, `Date`, or class instances here
 * without converting to a primitive first (string ISO, plain number).
 */
export type RuleDetails = Readonly<Record<string, unknown>>;

export interface RuleResult {
  readonly rule: RuleId;
  readonly passed: boolean;
  readonly details: RuleDetails;
}

// ---------------------------------------------------------------------------
// Snapshot persisted to orders.compliance_check_payload
// ---------------------------------------------------------------------------

/**
 * Plain-number flavor of the per-transaction limits for the persisted
 * snapshot. Built once at the snapshot site by calling `.toNumber()` on
 * the `Decimal` constants in `constants.ts`. The snapshot is read-only
 * audit data; downstream consumers do not re-aggregate against it, so
 * float64 representation is acceptable.
 */
export interface ComplianceLimitsSnapshot {
  readonly flowerGramsMax: number;
  readonly concentrateGramsMax: number;
  readonly edibleThcMgMax: number;
}

export interface ComplianceTotalsSnapshot {
  readonly flowerGrams: number;
  readonly concentrateGrams: number;
  readonly edibleThcMg: number;
}

export interface ComplianceEvaluation {
  readonly passed: boolean;
  readonly rules: readonly RuleResult[];
  readonly cartTotals: ComplianceTotalsSnapshot;
  readonly limits: ComplianceLimitsSnapshot;
  /** ISO-8601 timestamp at which the evaluation was run (UTC). */
  readonly evaluatedAt: string;
  /** Matches `COMPLIANCE_EVALUATION_VERSION` at the time of evaluation. */
  readonly evaluationVersion: string;
}
