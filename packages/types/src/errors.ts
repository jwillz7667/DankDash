export type ErrorDetails = Readonly<Record<string, unknown>>;

export interface ErrorEnvelope {
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly details: ErrorDetails;
    readonly request_id?: string;
  };
}

/**
 * Base class for every error that crosses a domain boundary.
 *
 * Concrete subclasses set `code` (stable, machine-readable, SCREAMING_SNAKE_CASE)
 * and `statusCode` (HTTP status). The NestJS global exception filter maps any
 * `DomainError` to the standard error envelope from openapi-excerpt.yaml.
 *
 * Non-`DomainError` exceptions are treated as unexpected and surfaced as
 * `INTERNAL_ERROR` — never let raw stack traces leave the process.
 */
// The single sanctioned direct `Error` subclass: every other error in the
// codebase extends DomainError (enforced by no-restricted-syntax, audit L-24).
// eslint-disable-next-line no-restricted-syntax
export abstract class DomainError extends Error {
  public abstract readonly code: string;
  public abstract readonly statusCode: number;
  public readonly details: ErrorDetails;
  public override readonly cause?: unknown;

  protected constructor(message: string, details: ErrorDetails = {}, cause?: unknown) {
    super(message);
    this.name = this.constructor.name;
    this.details = details;
    if (cause !== undefined) {
      this.cause = cause;
    }
    if (typeof Error.captureStackTrace === 'function') {
      Error.captureStackTrace(this, this.constructor);
    }
  }
}

export class ValidationError extends DomainError {
  public readonly code = 'VALIDATION_FAILED';
  public readonly statusCode = 422;

  constructor(message: string, details: ErrorDetails = {}, cause?: unknown) {
    super(message, details, cause);
  }
}

export class AuthError extends DomainError {
  public readonly code: string;
  public readonly statusCode = 401;

  constructor(
    code:
      | 'UNAUTHENTICATED'
      | 'INVALID_CREDENTIALS'
      | 'TOKEN_EXPIRED'
      | 'TOKEN_INVALID'
      | 'TOKEN_REVOKED'
      | 'MFA_REQUIRED'
      | 'MFA_CODE_INVALID'
      | 'KYC_REQUIRED'
      | 'SESSION_EXPIRED',
    message: string,
    details: ErrorDetails = {},
    cause?: unknown,
  ) {
    super(message, details, cause);
    this.code = code;
  }
}

export class ForbiddenError extends DomainError {
  public readonly code = 'FORBIDDEN';
  public readonly statusCode = 403;

  constructor(message: string, details: ErrorDetails = {}, cause?: unknown) {
    super(message, details, cause);
  }
}

export class NotFoundError extends DomainError {
  public readonly code = 'NOT_FOUND';
  public readonly statusCode = 404;

  constructor(resource: string, identifier: string | number, cause?: unknown) {
    super(`${resource} not found`, { resource, identifier }, cause);
  }
}

export class ConflictError extends DomainError {
  public readonly code: string;
  public readonly statusCode = 409;

  constructor(code: string, message: string, details: ErrorDetails = {}, cause?: unknown) {
    super(message, details, cause);
    this.code = code;
  }
}

/**
 * Raised when a cart, order, or related entity fails a Minnesota
 * cannabis compliance rule. Always include the failing rule(s) in `details`
 * — the API surfaces them so the client can give a precise UX message.
 */
export class ComplianceError extends DomainError {
  public readonly code: string;
  public readonly statusCode = 422;

  constructor(
    code:
      | 'COMPLIANCE_AGE_REQUIRED'
      | 'COMPLIANCE_KYC_REQUIRED'
      | 'COMPLIANCE_HOURS_VIOLATION'
      | 'COMPLIANCE_LIMIT_EXCEEDED'
      | 'COMPLIANCE_GEOFENCE_VIOLATION'
      | 'COMPLIANCE_LICENSE_INVALID'
      | 'COMPLIANCE_PRODUCT_INVALID'
      | 'COMPLIANCE_ID_SCAN_REQUIRED'
      | 'COMPLIANCE_EVALUATION_FAILED',
    message: string,
    details: ErrorDetails = {},
    cause?: unknown,
  ) {
    super(message, details, cause);
    this.code = code;
  }
}

export class InventoryError extends DomainError {
  public readonly code = 'INSUFFICIENT_INVENTORY';
  public readonly statusCode = 409;

  constructor(message: string, details: ErrorDetails = {}, cause?: unknown) {
    super(message, details, cause);
  }
}

/**
 * Raised when a promo code cannot be applied — invalid/unknown code, outside
 * its active window, wrong dispensary, cart under the minimum, or a redemption
 * cap hit. 422 (client-correctable, same class as ValidationError /
 * ComplianceError). The `code` carries the precise reason so the client can
 * render a specific message near the promo field.
 */
export class PromoError extends DomainError {
  public readonly code: string;
  public readonly statusCode = 422;

  constructor(
    code:
      | 'PROMO_NOT_FOUND'
      | 'PROMO_INACTIVE'
      | 'PROMO_NOT_STARTED'
      | 'PROMO_EXPIRED'
      | 'PROMO_WRONG_DISPENSARY'
      | 'PROMO_MIN_SUBTOTAL'
      | 'PROMO_EXHAUSTED'
      | 'PROMO_ALREADY_USED',
    message: string,
    details: ErrorDetails = {},
    cause?: unknown,
  ) {
    super(message, details, cause);
    this.code = code;
  }
}

export class PaymentError extends DomainError {
  public readonly code: string;
  public readonly statusCode: number;

  constructor(
    code:
      | 'PAYMENT_DECLINED'
      | 'PAYMENT_METHOD_INVALID'
      | 'PAYMENT_PROVIDER_UNAVAILABLE'
      | 'PAYMENT_WEBHOOK_SIGNATURE_INVALID'
      | 'PAYMENT_AMOUNT_MISMATCH'
      | 'REFUND_NOT_ALLOWED',
    message: string,
    details: ErrorDetails = {},
    statusCode = 402,
    cause?: unknown,
  ) {
    super(message, details, cause);
    this.code = code;
    this.statusCode = statusCode;
  }
}

export class ExternalServiceError extends DomainError {
  public readonly code = 'EXTERNAL_SERVICE_ERROR';
  public readonly statusCode = 502;

  constructor(service: string, message: string, details: ErrorDetails = {}, cause?: unknown) {
    super(message, { ...details, service }, cause);
  }
}

/**
 * Raised when a repository layer detects an infrastructure invariant
 * violation — e.g. `INSERT ... RETURNING *` returns zero rows, a row that
 * was just written cannot be re-read, or a state transition references a
 * row that has vanished. These are bugs, not user errors; the API surfaces
 * them as INTERNAL_ERROR but the stable `REPOSITORY_INVARIANT_VIOLATION`
 * code lets ops alert on them distinctly from generic 500s.
 */
export class RepositoryError extends DomainError {
  public readonly code = 'REPOSITORY_INVARIANT_VIOLATION';
  public readonly statusCode = 500;

  constructor(message: string, details: ErrorDetails = {}, cause?: unknown) {
    super(message, details, cause);
  }
}

/**
 * Raised when a caller breaks a pure function's documented contract: a
 * negative price, an empty line list, a non-positive retry budget, a
 * non-finite coordinate. Like RepositoryError these are programmer errors,
 * not user input (request validation rejects bad input earlier with
 * ValidationError), so they surface as a 500 with a stable
 * `INVARIANT_VIOLATION` code ops can alert on. Replaces the raw
 * `RangeError` / `TypeError` throws the lint rule now bans (audit L-24).
 */
export class InvariantError extends DomainError {
  public readonly code = 'INVARIANT_VIOLATION';
  public readonly statusCode = 500;

  constructor(message: string, details: ErrorDetails = {}, cause?: unknown) {
    super(message, details, cause);
  }
}

export class RateLimitError extends DomainError {
  public readonly code = 'RATE_LIMIT_EXCEEDED';
  public readonly statusCode = 429;

  constructor(message: string, details: ErrorDetails = {}, cause?: unknown) {
    super(message, details, cause);
  }
}

export type EncryptionErrorCode =
  | 'ENCRYPTION_CONFIG_INVALID'
  | 'ENCRYPTION_FAILED'
  | 'DECRYPTION_FAILED';

/**
 * Raised by the column-encryption helper when a master key is misconfigured,
 * an encrypt operation fails (rare — generally a programmer error), or a
 * decrypt fails because the ciphertext is tampered, the wrong master key was
 * supplied, or the bound context (AAD) does not match the column the value
 * was written to. Surfaces as INTERNAL_ERROR at the API boundary; alerts on
 * the distinct code so operators can distinguish from generic 500s.
 */
export class EncryptionError extends DomainError {
  public readonly code: EncryptionErrorCode;
  public readonly statusCode = 500;

  constructor(
    code: EncryptionErrorCode,
    message: string,
    details: ErrorDetails = {},
    cause?: unknown,
  ) {
    super(message, details, cause);
    this.code = code;
  }
}

export type ConfigErrorCode = 'CONFIG_INVALID' | 'CONFIG_MISSING';

/**
 * Raised at boot when a runtime configuration value cannot be parsed,
 * decoded, or otherwise made usable — distinct from `ValidationError`
 * which is for request input. Surfaces as `INTERNAL_ERROR` to clients
 * (config bugs should never reach end users); the stable `CONFIG_INVALID`
 * / `CONFIG_MISSING` codes let ops alert on them separately from generic
 * 500s. Process should fail fast — `enableShutdownHooks` will not have run
 * if this is thrown from a NestJS factory provider, which is desirable.
 */
export class ConfigError extends DomainError {
  public readonly code: ConfigErrorCode;
  public readonly statusCode = 500;

  constructor(code: ConfigErrorCode, message: string, details: ErrorDetails = {}, cause?: unknown) {
    super(message, details, cause);
    this.code = code;
  }
}

export type KycErrorCode =
  | 'KYC_INQUIRY_FAILED'
  | 'KYC_WEBHOOK_SIGNATURE_INVALID'
  | 'KYC_WEBHOOK_PAYLOAD_INVALID'
  | 'KYC_WEBHOOK_TIMESTAMP_STALE'
  | 'KYC_AGE_UNDER_MINIMUM'
  | 'KYC_DOB_MISSING';

const KYC_STATUS_CODES: Readonly<Record<KycErrorCode, number>> = {
  KYC_INQUIRY_FAILED: 502,
  KYC_WEBHOOK_SIGNATURE_INVALID: 401,
  KYC_WEBHOOK_PAYLOAD_INVALID: 400,
  KYC_WEBHOOK_TIMESTAMP_STALE: 400,
  KYC_AGE_UNDER_MINIMUM: 422,
  KYC_DOB_MISSING: 422,
};

/**
 * Raised by the Persona KYC integration when:
 *   - The upstream API call to create an inquiry fails (502 — provider issue).
 *   - A webhook signature, timestamp, or payload shape cannot be validated
 *     (401 / 400 — caller did not present a trustworthy request).
 *   - A verified inquiry returns a DOB that is missing or under the MN
 *     adult-use minimum of 21 years (422 — user is not eligible).
 *
 * The age and DOB cases surface as 422 because the *request* was well-formed
 * but the *applicant* failed compliance. Signature / timestamp / payload
 * failures are caller-fault and surface as 4xx. Provider failures surface as
 * 502 so ops can alert on Persona availability distinct from client errors.
 */
export class KycError extends DomainError {
  public readonly code: KycErrorCode;
  public readonly statusCode: number;

  constructor(code: KycErrorCode, message: string, details: ErrorDetails = {}, cause?: unknown) {
    super(message, details, cause);
    this.code = code;
    this.statusCode = KYC_STATUS_CODES[code];
  }
}

export type DriverErrorCode =
  | 'DRIVER_NOT_FOUND'
  | 'DRIVER_ALREADY_REGISTERED'
  | 'DRIVER_SHIFT_ALREADY_ACTIVE'
  | 'DRIVER_SHIFT_NOT_ACTIVE'
  | 'DRIVER_STATUS_INVALID'
  | 'DRIVER_OFFER_NOT_FOUND'
  | 'DRIVER_OFFER_EXPIRED'
  | 'DRIVER_OFFER_NOT_YOURS'
  | 'DRIVER_OFFER_ALREADY_RESPONDED'
  | 'DRIVER_BUSY_WITH_ORDER'
  | 'DRIVER_ORDER_NOT_ACTIVE'
  | 'DRIVER_DELIVERY_NOT_AVAILABLE'
  | 'DRIVER_DELIVERY_ALREADY_CLAIMED'
  | 'DRIVER_BACKGROUND_INCOMPLETE'
  | 'DRIVER_INSURANCE_EXPIRED'
  | 'DRIVER_INSURANCE_MISSING'
  | 'DRIVER_NOT_ONLINE'
  | 'DRIVER_OUT_OF_RANGE'
  | 'DRIVER_LOCATION_STALE'
  | 'DRIVER_APPLICATION_FORBIDDEN'
  | 'DRIVER_ROLE_CHANGED'
  | 'DRIVER_DOCUMENT_INVALID';

const DRIVER_STATUS_CODES: Readonly<Record<DriverErrorCode, number>> = {
  DRIVER_NOT_FOUND: 404,
  DRIVER_ALREADY_REGISTERED: 409,
  DRIVER_SHIFT_ALREADY_ACTIVE: 409,
  DRIVER_SHIFT_NOT_ACTIVE: 422,
  DRIVER_STATUS_INVALID: 422,
  DRIVER_OFFER_NOT_FOUND: 404,
  DRIVER_OFFER_EXPIRED: 410,
  DRIVER_OFFER_NOT_YOURS: 403,
  DRIVER_OFFER_ALREADY_RESPONDED: 409,
  DRIVER_BUSY_WITH_ORDER: 409,
  DRIVER_ORDER_NOT_ACTIVE: 409,
  // Open-pool delivery claim: the order was never claimable (404-ish but
  // the row exists, so 404) vs. another driver won the first-come race
  // (409 Conflict — the dasher app maps this to "another driver grabbed
  // it" and drops the pin).
  DRIVER_DELIVERY_NOT_AVAILABLE: 404,
  DRIVER_DELIVERY_ALREADY_CLAIMED: 409,
  DRIVER_BACKGROUND_INCOMPLETE: 422,
  DRIVER_INSURANCE_EXPIRED: 422,
  DRIVER_INSURANCE_MISSING: 422,
  DRIVER_NOT_ONLINE: 422,
  // Open-pool claim re-checks (audit L-1): the pickup is outside the
  // dispatch radius of the driver's stored position, or that position is
  // too old to trust.
  DRIVER_OUT_OF_RANGE: 422,
  DRIVER_LOCATION_STALE: 422,
  // Driver applications are for customer accounts only (audit L-3).
  DRIVER_APPLICATION_FORBIDDEN: 403,
  // The access token's role predates a role change (e.g. an approved driver
  // still holding a customer token). The client refreshes its session and
  // retries once.
  DRIVER_ROLE_CHANGED: 403,
  // A driver-application document key failed server verification (wrong
  // prefix, missing object, oversize, wrong type).
  DRIVER_DOCUMENT_INVALID: 422,
};

/**
 * Raised by the driver + dispatch surfaces. Each code carries its own HTTP
 * status from `DRIVER_STATUS_CODES` so callers don't have to memorise the
 * mapping; 404 for "no such driver/offer", 403 for cross-driver poking, 410
 * Gone for an offer that timed out, 409 Conflict for state races (already
 * registered, shift already active, offer already responded), 422 for the
 * "request is well-formed but the driver state forbids this" cases.
 */
export class DriverError extends DomainError {
  public readonly code: DriverErrorCode;
  public readonly statusCode: number;

  constructor(code: DriverErrorCode, message: string, details: ErrorDetails = {}, cause?: unknown) {
    super(message, details, cause);
    this.code = code;
    this.statusCode = DRIVER_STATUS_CODES[code];
  }
}

export type DisputeErrorCode =
  | 'DISPUTE_NOT_FOUND'
  | 'DISPUTE_ALREADY_EXISTS'
  | 'DISPUTE_ORDER_NOT_ELIGIBLE'
  | 'DISPUTE_WINDOW_CLOSED'
  | 'DISPUTE_ALREADY_RESOLVED'
  | 'DISPUTE_RESOLUTION_NOTE_REQUIRED';

const DISPUTE_STATUS_CODES: Readonly<Record<DisputeErrorCode, number>> = {
  DISPUTE_NOT_FOUND: 404,
  // One open dispute per order (the `order_disputes.order_id` UNIQUE
  // constraint). A second report while one is already on file is a 409.
  DISPUTE_ALREADY_EXISTS: 409,
  // Order is not in a state a customer can dispute (only a delivered order
  // can be reported on) — well-formed request, business-rule refusal → 422.
  DISPUTE_ORDER_NOT_ELIGIBLE: 422,
  // The post-delivery reporting window has closed (see DISPUTE_WINDOW_HOURS).
  DISPUTE_WINDOW_CLOSED: 422,
  // The dispute has already been resolved/withdrawn and cannot be resolved
  // again — mirrors the order machine refusing a second DISPUTE_RESOLVED.
  DISPUTE_ALREADY_RESOLVED: 409,
  // A "no action" resolution must carry a note explaining the decision.
  DISPUTE_RESOLUTION_NOTE_REQUIRED: 422,
};

/**
 * Raised by the order-dispute / support surface. Consumers open a dispute
 * on a delivered order (missing item, wrong item, quality, late); vendors
 * resolve it (issue a refund through the existing refund flow, or record a
 * no-action decision). Each code carries its own HTTP status: 404 for a
 * missing dispute/order, 409 for the one-open-dispute and already-resolved
 * races, 422 for the well-formed-but-refused business rules.
 */
export class DisputeError extends DomainError {
  public readonly code: DisputeErrorCode;
  public readonly statusCode: number;

  constructor(
    code: DisputeErrorCode,
    message: string,
    details: ErrorDetails = {},
    cause?: unknown,
  ) {
    super(message, details, cause);
    this.code = code;
    this.statusCode = DISPUTE_STATUS_CODES[code];
  }
}

export type PasswordErrorCode =
  | 'PASSWORD_HASH_FAILED'
  | 'PASSWORD_HASH_MALFORMED'
  | 'PASSWORD_INPUT_INVALID';

/**
 * Raised by the password hashing primitive when:
 *   - argon2 fails to produce a hash (system / config problem, not user input)
 *   - a stored hash cannot be parsed (DB corruption or hand-edited row)
 *   - the input violates a defensive ceiling (>1024 bytes pre-HMAC)
 *
 * "Wrong password" is NOT a `PasswordError` — verify() returns false in that
 * case and the caller converts it to `AuthError('INVALID_CREDENTIALS')`.
 * Mapping is intentional: surfacing distinct error codes for crypto failures
 * lets ops alert on them without drowning in normal failed-login noise.
 */
export class PasswordError extends DomainError {
  public readonly code: PasswordErrorCode;
  public readonly statusCode = 500;

  constructor(
    code: PasswordErrorCode,
    message: string,
    details: ErrorDetails = {},
    cause?: unknown,
  ) {
    super(message, details, cause);
    this.code = code;
  }
}

/**
 * Raised when a feature has been intentionally disabled at the deployment
 * (its `ENABLE_*` flag is false) but a request reached a code path that
 * needs it. 503 Service Unavailable is the right status: the surface
 * isn't broken, the deployment is simply not offering it right now.
 *
 * Used by the API's `createDisabledFeatureProxy` to keep the DI graph
 * satisfied at module construction without requiring credentials for a
 * service that won't be called.
 */
export class FeatureDisabledError extends DomainError {
  public readonly code = 'FEATURE_DISABLED';
  public readonly statusCode = 503;

  constructor(feature: string, details: ErrorDetails = {}) {
    super(`feature '${feature}' is disabled`, { ...details, feature });
  }
}

export function toErrorEnvelope(error: DomainError, requestId?: string): ErrorEnvelope {
  return {
    error: {
      code: error.code,
      message: error.message,
      details: error.details,
      ...(requestId !== undefined ? { request_id: requestId } : {}),
    },
  };
}
