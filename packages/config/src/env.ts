import { ConfigError } from '@dankdash/types';
import { z } from 'zod';

const booleanFromString = z
  .union([z.boolean(), z.enum(['true', 'false', '1', '0', 'yes', 'no'])])
  .transform((value): boolean => {
    if (typeof value === 'boolean') return value;
    return value === 'true' || value === '1' || value === 'yes';
  });

const portSchema = z.coerce.number().int().min(1).max(65535);
const positiveInt = z.coerce.number().int().positive();

export const EnvSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'staging', 'production']).default('development'),
    // Which deployment this process serves, independent of NODE_ENV (every
    // Railway service file pins NODE_ENV=production, including staging and
    // preview environments that share it). Guards that must only fire for
    // the real production deployment (e.g. "Metrc must be enabled") key on
    // this. When unset it is inferred from NODE_ENV, so production stays
    // strict by default; staging/preview set it explicitly.
    DEPLOYMENT_ENVIRONMENT: z.enum(['local', 'preview', 'staging', 'production']).optional(),

    DATABASE_URL: z.string().url(),
    DATABASE_URL_TEST: z.string().url().optional(),
    DATABASE_POOL_SIZE: positiveInt.default(10),
    DATABASE_SLOW_QUERY_MS: positiveInt.default(500),
    // Per-statement runtime cap (ms). 0 disables. Workers override to a
    // higher value (e.g. 300000 = 5 minutes) for legitimate batch jobs;
    // the API + realtime keep the 30s default. See migration 0006.
    DATABASE_STATEMENT_TIMEOUT_MS: z.coerce.number().int().nonnegative().default(30_000),
    // Idle-in-transaction abort (ms). 0 disables. Workers can raise this
    // too — long pickup-then-commit cycles are normal in nightly reconciliation.
    DATABASE_IDLE_IN_TXN_TIMEOUT_MS: z.coerce.number().int().nonnegative().default(60_000),

    REDIS_URL: z.string().url(),

    JWT_PRIVATE_KEY_BASE64: z.string().min(1),
    JWT_PUBLIC_KEY_BASE64: z.string().min(1),
    JWT_ACCESS_TTL_SECONDS: positiveInt.default(900),
    JWT_REFRESH_TTL_SECONDS: positiveInt.default(2_592_000),
    // Apple §10.4 checkout handoff. The iOS consumer hits POST
    // /v1/auth/checkout-handoff and opens the returned `exchangeUrl`
    // inside SFSafariViewController; checkout-web is the only surface
    // that touches the payment flow. CHECKOUT_BASE_URL is the
    // fully-qualified prefix the API embeds in the response so iOS
    // never composes its own URL — pinned per environment so a misconfigured
    // staging build cannot accidentally redirect to production checkout.
    // The handoff token is single-shot with a tight TTL; 5 minutes is the
    // Apple-spec-aligned default (one cold-start + one retry budget).
    CHECKOUT_BASE_URL: z.string().url().default('https://app.dankdash.com'),
    // Public origin of the vendor portal (Vercel). The API only lets Aeropay
    // send a dispensary bank link back to `${PORTAL_BASE_URL origin}/payouts`
    // (audit L-22); consumer and driver links must return to
    // `${CHECKOUT_BASE_URL origin}/payment-methods/linked`. Outside
    // production, localhost return URLs are also accepted for local builds.
    PORTAL_BASE_URL: z.string().url().default('https://dankdash.business'),
    CHECKOUT_HANDOFF_TTL_SECONDS: positiveInt.default(300),
    PASSWORD_PEPPER: z.string().min(32, 'PASSWORD_PEPPER must be at least 32 bytes'),

    COLUMN_ENCRYPTION_KEY_BASE64: z
      .string()
      .min(44, 'COLUMN_ENCRYPTION_KEY_BASE64 must decode to 32 bytes'),

    DOCUMENT_HASH_PEPPER_BASE64: z
      .string()
      .min(44, 'DOCUMENT_HASH_PEPPER_BASE64 must decode to at least 32 bytes'),

    R2_ACCOUNT_ID: z.string().min(1),
    R2_ACCESS_KEY_ID: z.string().min(1),
    R2_SECRET_ACCESS_KEY: z.string().min(1),
    R2_BUCKET_NAME: z.string().min(1),
    R2_PUBLIC_BASE_URL: z.string().url().optional(),
    // Private bucket for Restricted and sensitive objects: driver license /
    // insurance / registration scans (audit H-21) and driver GPS archives
    // (audit H-19). Never served publicly and must not be the public
    // product-image bucket; reachable only through short-lived presigned
    // URLs. Optional so dev/preview and environments without driver
    // onboarding boot; consumers fail closed (the upload surface with a 503,
    // the archiver by refusing to archive) when it is missing.
    R2_PRIVATE_BUCKET_NAME: z.string().min(1).optional(),

    AEROPAY_CLIENT_ID: z.string().min(1),
    AEROPAY_CLIENT_SECRET: z.string().min(1),
    AEROPAY_WEBHOOK_SECRET: z.string().min(1),
    AEROPAY_API_BASE_URL: z.string().url().default('https://api.aeropay.com'),

    PERSONA_API_KEY: z.string().min(1),
    PERSONA_WEBHOOK_SECRET: z.string().min(1),
    PERSONA_TEMPLATE_ID: z.string().min(1),

    VERIFF_API_KEY: z.string().min(1),
    VERIFF_WEBHOOK_SECRET: z.string().min(1),
    VERIFF_API_BASE_URL: z.string().url().default('https://stationapi.veriff.com'),

    METRC_API_KEY: z.string().min(1),
    METRC_USER_KEY: z.string().min(1),
    METRC_API_BASE_URL: z.string().url().default('https://api-mn.metrc.com'),

    MAPBOX_ACCESS_TOKEN: z.string().min(1),

    /**
     * Server-side address geocoding (audit H-2). Every saved delivery address
     * is geocoded by the API; the client's coordinates are only a drift
     * check. `google` calls the Google Geocoding API with
     * `GOOGLE_MAPS_API_KEY`. `fake` is a deterministic local/test stand-in
     * and is refused at boot when NODE_ENV=production (and by env-check).
     */
    GEOCODING_PROVIDER: z.enum(['google', 'fake']).default('fake'),
    GOOGLE_MAPS_API_KEY: z.string().min(1).optional(),
    /**
     * Maximum distance (meters) between the client-submitted coordinates and
     * the server geocode before an address is rejected as inconsistent.
     */
    GEOCODING_MAX_DRIFT_METERS: z.coerce.number().positive().default(300),

    TWILIO_ACCOUNT_SID: z.string().min(1),
    TWILIO_AUTH_TOKEN: z.string().min(1),
    // Used by the masked-number Proxy product for driver↔customer calls
    // and texts during an active delivery — distinct from the messaging
    // service used for transactional SMS (`TWILIO_MESSAGING_SERVICE_SID`).
    TWILIO_PROXY_SERVICE_SID: z.string().min(1),
    // Outbound transactional SMS (order updates, payment failures, refund
    // notices). Either a Messaging Service SID (`MGxxxx`, preferred — lets
    // Twilio pick the best sender from a pool) or, when unset, the
    // provider falls back to `TWILIO_FROM_NUMBER`. Exactly one must be
    // configured for SMS delivery to be enabled at runtime.
    TWILIO_MESSAGING_SERVICE_SID: z.string().min(1).optional(),
    TWILIO_FROM_NUMBER: z
      .string()
      .regex(/^\+\d{8,15}$/u, 'TWILIO_FROM_NUMBER must be in E.164 format')
      .optional(),

    RESEND_API_KEY: z.string().min(1),
    RESEND_FROM_EMAIL: z.string().email().default('orders@dankdash.com'),

    APNS_KEY_ID: z.string().min(1),
    APNS_TEAM_ID: z.string().min(1),
    // APNs topic for the consumer app (DankDash).
    APNS_BUNDLE_ID: z.string().min(1),
    // APNs topic for the driver app (DankDasher). Driver device tokens are
    // bound to this bundle; pushing them under the consumer topic is
    // rejected with DeviceTokenNotForTopic. Must differ from APNS_BUNDLE_ID
    // (enforced in loadEnv).
    APNS_DRIVER_BUNDLE_ID: z.string().min(1),
    APNS_PRIVATE_KEY_BASE64: z.string().min(1),
    // APNs environment, set explicitly per deployment (audit L-18). TestFlight
    // and App Store builds hold production tokens whatever NODE_ENV says.
    // The `false` default only applies outside production: loadEnv refuses a
    // NODE_ENV=production boot that leaves it unset, because sandbox pushes
    // of production tokens fail with BadDeviceToken and retire every token.
    APNS_PRODUCTION: booleanFromString.default(false),

    SENTRY_DSN: z.string().url().optional(),
    OTEL_EXPORTER_OTLP_ENDPOINT: z.string().url().optional(),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),

    // Number of reverse-proxy hops in front of apps/api whose
    // X-Forwarded-For entries are trusted when resolving the client IP.
    // Railway runs one edge proxy, hence 1. Never "trust all": the
    // left-most XFF entry is client-controlled (H-16).
    TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(10).default(1),
    // Bearer secret Prometheus presents on GET /v1/metrics. Unset means the
    // endpoint answers 404 to everyone (fail closed). Replaces the old
    // source-IP allowlist, which X-Forwarded-For could spoof (L-20).
    METRICS_TOKEN: z.string().min(32, 'METRICS_TOKEN must be at least 32 characters').optional(),

    PORT: portSchema.default(3000),
    REALTIME_PORT: portSchema.default(3001),
    WORKERS_METRICS_PORT: portSchema.default(3002),

    ENABLE_AEROPAY: booleanFromString.default(true),
    ENABLE_METRC: booleanFromString.default(false),
    ENABLE_PERSONA: booleanFromString.default(true),
    ENABLE_VERIFF: booleanFromString.default(true),
    // Twilio (transactional SMS) and Resend (transactional email) are
    // surfaced as feature flags so deployments without those creds can
    // boot. When the flag is `false` the API installs a no-op provider
    // that records a non-retryable skip on every send — the order
    // lifecycle continues, the notification row carries the reason.
    ENABLE_TWILIO: booleanFromString.default(true),
    ENABLE_RESEND: booleanFromString.default(true),
    // Swagger UI + the generated OpenAPI document expose the full internal
    // API surface (including compliance-gated paths). Non-production
    // environments always mount it for developer convenience; production
    // mounts it only when this flag is explicitly set, so a default prod
    // deploy never leaks the schema. See apps/api/src/main.ts.
    ENABLE_API_DOCS: booleanFromString.default(false),

    // Browser origins permitted to read API responses — the vendor portal
    // (Vercel) and the consumer checkout web app. Comma-separated exact
    // matches; no wildcards. Empty/unset leaves CORS disabled, which is
    // correct for the native iOS clients since CORS is a browser-only
    // concern. Consumed by apps/api/src/main.ts.
    CORS_ALLOWED_ORIGINS: z
      .string()
      .optional()
      .transform((value): readonly string[] =>
        value === undefined
          ? []
          : value
              .split(',')
              .map((origin) => origin.trim())
              .filter((origin) => origin.length > 0),
      ),

    /**
     * Routes driver cashout requests to the real
     * `AeropayClient.createPayout` when true; defaults to false so
     * Phase 20 ships the persistence-only flow until the driver-side
     * KYC + bank-link work lands. Flipping this on without the
     * upstream wiring is a soft fail — see
     * `LiveAeropayDriverPayoutGateway` in
     * `apps/api/src/modules/drivers/services/aeropay-driver-payout.gateway.ts`.
     */
    AEROPAY_LIVE: booleanFromString.default(false),

    /**
     * Test-only payment bypass. When `true`, `POST /v1/carts/:id/checkout`
     * skips the real Aeropay charge AND the linked-bank-account
     * requirement, recording a `provider: 'bypass'` payment_transactions
     * row instead. The order is still created in `placed` and reaches the
     * vendor queue, so the consumer↔vendor↔driver order flow can be
     * exercised end-to-end without a funded payment method.
     *
     * Bounded blast radius:
     *   - Defaults `false`; turning it on is an explicit, audited operator
     *     choice. The API logs a boot-time `warn` whenever it is enabled so
     *     it is never silently on (see apps/api/src/main.ts).
     *   - Every bypassed payment is queryable by `provider = 'bypass'`, so
     *     bypassed orders are always distinguishable from real ones.
     *   - Compliance is NEVER bypassed — only the payment leg. The
     *     server-authoritative compliance evaluation still runs inside the
     *     checkout transaction and is snapshotted onto the order.
     */
    PAYMENTS_BYPASS_ENABLED: booleanFromString.default(false),

    /**
     * Open delivery pool. When `true` (default), a ready order
     * (`awaiting_driver`) is claimable by ANY eligible online driver
     * within the dispatch radius — the dispatch worker skips its
     * sequential `OFFER_NEXT` targeting (no per-driver `dispatch_offers`
     * rows), and drivers claim straight off the pool via
     * `POST /v1/driver/deliveries/:orderId/claim` (first-come-wins via
     * the order state-machine guard). The overall dispatch-budget
     * timeout → `DISPATCH_FAILED` safety net stays active so an order
     * nobody claims still fails out instead of hanging.
     *
     * Set `false` to revert to the legacy single-best-driver targeting
     * (`packages/dispatch` scorer + timed offers). Gated so the behaviour
     * change is reversible without a code deploy.
     */
    DISPATCH_OPEN_POOL_ENABLED: booleanFromString.default(true),

    /**
     * Driver→dispensary dispatch radius in miles — the max distance a
     * driver can be from the pickup and still be a candidate (legacy
     * targeting) or see the order on the open-pool board. Default 10mi
     * per spec §8.3, but the Twin Cities metro is far wider than that, so
     * this is tunable without a code deploy. Read by the dispatch worker
     * (overrides `DEFAULT_SCORING_PARAMS.maxRadiusMeters`) and the
     * open-pool `available` query. Used for both the candidate filter and
     * the distance-score normalisation.
     */
    DISPATCH_RADIUS_MILES: z.coerce.number().positive().default(10),
  })
  // `process.env` is necessarily polluted with PATH, HOME, npm_*, RAILWAY_*,
  // VSCODE_*, etc. The validator should care about *required* keys, not
  // forbid unknown ones; passthrough preserves them in the parsed object
  // for libraries (Sentry, OTEL) that read directly from process.env.
  .passthrough();

export type Env = z.infer<typeof EnvSchema>;

export interface LoadEnvOptions {
  readonly source?: NodeJS.ProcessEnv;
  /**
   * When `true`, missing optional secrets are tolerated. Used in CI lint /
   * typecheck / test entrypoints that don't actually call third-party APIs.
   *
   * When omitted, the loader falls back to `source.ALLOW_PARTIAL_ENV === '1'`
   * so a single env-var opt-in works uniformly for every call site —
   * including module factories (drizzle, redis, rate-limit) that invoke
   * `loadEnv()` with no arguments and the NestJS `ConfigModule.validate`
   * bootstrap callback that receives `raw` but never explicit options.
   *
   * Set to `false` explicitly to force strict mode even when the env var
   * is present.
   */
  readonly allowPartial?: boolean;
}

export class EnvValidationError extends ConfigError {
  public readonly issues: ReadonlyArray<{ path: string; message: string }>;

  constructor(issues: ReadonlyArray<{ path: string; message: string }>) {
    const summary = issues.map((issue) => `  - ${issue.path}: ${issue.message}`).join('\n');
    super('CONFIG_INVALID', `Environment validation failed:\n${summary}`, {
      issueCount: issues.length,
    });
    this.issues = issues;
  }
}

/**
 * Like `schema.partial()` but preserves `.default(...)` semantics.
 *
 * `ZodObject.partial()` wraps every field in `ZodOptional`, which causes
 * Zod to short-circuit on `undefined` *before* the inner `ZodDefault`
 * has a chance to apply. The net effect is that env keys with sensible
 * defaults silently become `undefined` whenever the partial path is taken
 * — for example `SOCKET_CORS_ORIGINS` (defaults to `''`) crashed the
 * realtime bootstrap with "Cannot read properties of undefined (reading
 * 'trim')" when ALLOW_PARTIAL_ENV=1 was set.
 *
 * This helper only relaxes fields that are not already tolerant of
 * `undefined` (`ZodDefault`, `ZodOptional`, `ZodNullable`). Required
 * secrets become optional; defaulted/optional fields keep their existing
 * shape so the default value is honored.
 *
 * Exported so per-app slim schemas (e.g. `apps/realtime/src/env.ts`)
 * can use the same partial semantics as the shared loader.
 */
export function partialKeepingDefaults<T extends z.ZodRawShape>(
  schema: z.ZodObject<T>,
): z.ZodObject<z.ZodRawShape> {
  const shape: Record<string, z.ZodTypeAny> = {};
  for (const [key, field] of Object.entries(schema.shape)) {
    const f = field;
    const typeName = (f._def as { typeName?: string }).typeName;
    const tolerantOfUndefined =
      typeName === 'ZodDefault' || typeName === 'ZodOptional' || typeName === 'ZodNullable';
    shape[key] = tolerantOfUndefined ? f : f.optional();
  }
  return z.object(shape).passthrough();
}

/**
 * The deployment this process serves: `DEPLOYMENT_ENVIRONMENT` when set,
 * otherwise inferred from NODE_ENV (production stays production).
 */
export type DeploymentEnvironment = NonNullable<Env['DEPLOYMENT_ENVIRONMENT']>;

export function resolveDeploymentEnvironment(
  env: Pick<Env, 'NODE_ENV' | 'DEPLOYMENT_ENVIRONMENT'>,
): DeploymentEnvironment {
  if (env.DEPLOYMENT_ENVIRONMENT !== undefined) return env.DEPLOYMENT_ENVIRONMENT;
  if (env.NODE_ENV === 'production') return 'production';
  if (env.NODE_ENV === 'staging') return 'staging';
  return 'local';
}

/** APNs topic per app variant. The dispatcher picks the topic by variant. */
export function apnsBundleIdsByAppVariant(
  env: Pick<Env, 'APNS_BUNDLE_ID' | 'APNS_DRIVER_BUNDLE_ID'>,
): { readonly consumer: string; readonly driver: string } {
  return { consumer: env.APNS_BUNDLE_ID, driver: env.APNS_DRIVER_BUNDLE_ID };
}

/**
 * Cross-field rules a per-field schema cannot express. `EnvSchema` stays a
 * plain ZodObject (partialKeepingDefaults needs its shape), so these run
 * after the parse.
 */
function crossFieldIssues(
  source: NodeJS.ProcessEnv,
  data: Readonly<Record<string, unknown>>,
): Array<{ path: string; message: string }> {
  const issues: Array<{ path: string; message: string }> = [];
  const rawApnsProduction = source['APNS_PRODUCTION'];
  if (
    data['NODE_ENV'] === 'production' &&
    (rawApnsProduction === undefined || rawApnsProduction.trim() === '')
  ) {
    issues.push({
      path: 'APNS_PRODUCTION',
      message:
        'APNS_PRODUCTION must be set explicitly when NODE_ENV=production (audit L-18): a sandbox default would retire every production push token',
    });
  }
  const consumer = data['APNS_BUNDLE_ID'];
  const driver = data['APNS_DRIVER_BUNDLE_ID'];
  if (typeof consumer === 'string' && typeof driver === 'string' && consumer === driver) {
    issues.push({
      path: 'APNS_DRIVER_BUNDLE_ID',
      message:
        'APNS_DRIVER_BUNDLE_ID must differ from APNS_BUNDLE_ID: driver tokens belong to the driver app bundle',
    });
  }
  return issues;
}

export function loadEnv(options: LoadEnvOptions = {}): Env {
  const source = options.source ?? process.env;
  const requestedPartial = options.allowPartial ?? source['ALLOW_PARTIAL_ENV'] === '1';

  // Partial mode relaxes every required secret (JWT keys, column-encryption
  // key, payment/identity creds) to optional so CI lint/typecheck/test
  // entrypoints can boot without real secrets. In production that same
  // relaxation is a critical failure: the process would silently come up
  // with no auth signing key or no encryption key and serve traffic. So the
  // opt-in is refused whenever NODE_ENV resolves to production — regardless
  // of the env var OR an explicit `allowPartial: true` — and production
  // always validates strictly, failing loudly via EnvValidationError on any
  // missing secret. NODE_ENV is read from the same source; a leftover
  // ALLOW_PARTIAL_ENV=1 in prod is harmless when all secrets are present and
  // produces a clear validation error when they are not.
  const isProduction = source['NODE_ENV'] === 'production';
  const allowPartial = requestedPartial && !isProduction;

  const schema = allowPartial ? partialKeepingDefaults(EnvSchema) : EnvSchema;
  const result = schema.safeParse(source);

  if (!result.success) {
    const issues = result.error.issues.map((issue) => ({
      path: issue.path.join('.') || '(root)',
      message: issue.message,
    }));
    throw new EnvValidationError(issues);
  }

  const crossIssues = crossFieldIssues(source, result.data);
  if (crossIssues.length > 0) throw new EnvValidationError(crossIssues);

  return result.data as Env;
}
