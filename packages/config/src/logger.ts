import { createHash } from 'node:crypto';
import {
  pino,
  type DestinationStream,
  type Logger as PinoLogger,
  type LoggerOptions as PinoOptions,
} from 'pino';

export type Logger = PinoLogger;

export interface LoggerOptions {
  readonly name: string;
  readonly level?: PinoOptions['level'];
  readonly environment?: 'development' | 'test' | 'staging' | 'production';
  readonly extraRedactPaths?: readonly string[];
  /**
   * Optional sink for the structured logs. Defaults to pino's standard
   * destination (stdout). Primarily a test seam so redaction behavior can be
   * asserted in-process; when provided the pino-pretty transport is bypassed
   * (a custom destination and a transport are mutually exclusive in pino).
   */
  readonly destination?: DestinationStream;
  /**
   * Optional pino mixin. The api/realtime/workers pass
   * `requestContextMixin` from `@dankdash/observability` so every log
   * record carries the ALS-bound request_id/trace_id/span_id without
   * threading the request through every call site.
   */
  readonly mixin?: PinoOptions['mixin'];
}

/**
 * Leaf key names whose values are Restricted (DankDash-Technical-Spec.md
 * §8.1 — DOB, ID document numbers, scan images, license numbers, bank refs,
 * MFA secrets) or are credentials/session tokens. Both snake_case and
 * camelCase forms are listed because the same value is logged snake-cased in
 * raw SQL rows / webhook JSON and camel-cased in Drizzle row objects — a
 * single casing leaves the other form in plaintext.
 *
 * Append-only: never remove a key. The list is crossed with depth prefixes
 * below to produce the actual redaction paths.
 */
export const SENSITIVE_LEAF_KEYS: readonly string[] = [
  // Credentials & session/auth tokens
  'password',
  'passwordHash',
  'password_hash',
  'pepper',
  'mfa_secret',
  'mfaSecret',
  'mfa_secret_enc',
  'mfaSecretEnc',
  'refresh_token',
  'refreshToken',
  'refresh_token_hash',
  'refreshTokenHash',
  'access_token',
  'accessToken',
  // MFA enrollment / re-auth / realtime tickets (audit 2026-12-02 L-5, M-6)
  'currentPassword',
  'current_password',
  'secretBase32',
  'secret_base32',
  'otpauthUrl',
  'otpauth_url',
  'mfa_pending_secret_enc',
  'mfaPendingSecretEnc',
  'mfaCode',
  'mfa_code',
  'ticket',
  'token',
  'tokens',
  'session_token',
  'sessionToken',
  'id_token',
  'idToken',
  'secret',
  'client_secret',
  'clientSecret',
  'api_key',
  'apiKey',
  'webhook_secret',
  'webhookSecret',
  'otp',
  'reset_code',
  'resetCode',
  'verification_code',
  'verificationCode',
  'new_password',
  'newPassword',
  'metrc_api_key_enc',
  'metrcApiKeyEnc',
  'pos_credentials_enc',
  'posCredentialsEnc',
  // Identity — Restricted (§8.1)
  'date_of_birth',
  'dateOfBirth',
  'dob',
  'document_dob_value',
  'documentDobValue',
  'document_number',
  'documentNumber',
  'document_number_hash',
  'documentNumberHash',
  'license_number',
  'licenseNumber',
  'license_number_hash',
  'licenseNumberHash',
  'driver_license_number',
  'driverLicenseNumber',
  'scan_image_key',
  'scanImageKey',
  'delivery_id_scan_ref',
  'deliveryIdScanRef',
  // Payment & bank refs — Restricted (§8.1)
  'aeropay_account_ref',
  'aeropayAccountRef',
  'aeropay_payment_method_ref',
  'aeropayPaymentMethodRef',
  'bank_name',
  'bankName',
  'aeropay_account_ref_enc',
  'aeropayAccountRefEnc',
  'aeropay_payment_method_ref_enc',
  'aeropayPaymentMethodRefEnc',
  'bank_name_enc',
  'bankNameEnc',
  'date_of_birth_enc',
  'dateOfBirthEnc',
  'document_dob_value_enc',
  'documentDobValueEnc',
  'kyc_provider_ref',
  'kycProviderRef',
  // Veriff session id == orders.delivery_id_scan_ref (see above).
  'verification_id',
  'verificationId',
];

/**
 * Keys that are only sensitive in a request/notification payload context.
 * `code` is the MFA / password-reset code in a request body and in the
 * password-reset notification payload, but on an error object it is the
 * DomainError code (`MFA_NOT_ENROLLED`) that operators need. So it is
 * redacted only beneath the containers that carry user-submitted or
 * user-delivered secrets, never as a bare leaf.
 */
export const SENSITIVE_PAYLOAD_KEYS: readonly string[] = ['code'];
const PAYLOAD_CONTAINERS: readonly string[] = ['body', 'payload', 'query'];

/**
 * HTTP header names whose values are credentials or signatures. Lower-case
 * (Node normalises incoming header names). Shared with the Sentry scrubber in
 * `@dankdash/observability` so the two surfaces cannot drift.
 */
export const SENSITIVE_HEADER_NAMES: readonly string[] = [
  'authorization',
  'cookie',
  'set-cookie',
  'proxy-authorization',
  'x-api-key',
  'x-hmac-signature',
  'persona-signature',
  'aeropay-signature',
  'x-signature',
  'x-veriff-signature',
  'x-auth-client',
];

/**
 * pino's `*` wildcard matches EXACTLY one path segment, so a single `*.dob`
 * does not cover `context.user.dob` or the `err.details.dob` shape the
 * GlobalExceptionFilter logs (it logs the full error object, and a
 * DomainError carries its context bag under `.details`). We enumerate the
 * realistic nesting depths from the root down to five levels — deep enough
 * for `err.details.evaluation.results.details.dateOfBirth`-style compliance
 * payloads (audit L-16 / data L3), where the old depth-2 limit leaked.
 */
const DEPTH_PREFIXES: readonly string[] = ['', '*.', '*.*.', '*.*.*.', '*.*.*.*.', '*.*.*.*.*.'];

/** Bracket-quote a key when it is not a valid JS identifier (`set-cookie`). */
function segment(key: string): string {
  return /^[A-Za-z_$][\w$]*$/.test(key) ? `.${key}` : `["${key}"]`;
}

// Headers live at well-known request paths; enumerate those explicitly
// rather than as generic leaf keys so we don't redact unrelated fields that
// happen to be named `authorization`.
const HEADER_CONTAINERS: readonly string[] = [
  'req.headers',
  'request.headers',
  'headers',
  'res.headers',
  'response.headers',
  'err.response.headers',
  'err.request.headers',
  'err.config.headers',
];

const HEADER_REDACT_PATHS: readonly string[] = [
  'authorization',
  'cookie',
  ...HEADER_CONTAINERS.flatMap((container) =>
    SENSITIVE_HEADER_NAMES.map((name) => `${container}${segment(name)}`),
  ),
];

const PAYLOAD_REDACT_PATHS: readonly string[] = ['', '*.', '*.*.'].flatMap((prefix) =>
  PAYLOAD_CONTAINERS.flatMap((container) =>
    SENSITIVE_PAYLOAD_KEYS.map((key) => `${prefix}${container}.${key}`),
  ),
);

/**
 * Paths whose values must never leave the process in plaintext logs.
 * Sourced from DankDash-Technical-Spec.md §8 and PHASES doc 0.8.
 */
export const PII_REDACT_PATHS: readonly string[] = [
  ...DEPTH_PREFIXES.flatMap((prefix) => SENSITIVE_LEAF_KEYS.map((key) => `${prefix}${key}`)),
  ...PAYLOAD_REDACT_PATHS,
  ...HEADER_REDACT_PATHS,
];

/**
 * Stable, non-reversible correlation handle for a high-entropy external
 * identifier (Veriff session id, Aeropay payout/bank ref) so operators can
 * match log lines without the raw value ever being written (audit M-18).
 * 12 hex chars of SHA-256: enough to correlate, too short to be a useful
 * lookup key. Do NOT use for low-entropy values (DOB, last4) — a hash of a
 * small domain is trivially brute-forced; omit those entirely.
 */
export function logFingerprint(value: string | null | undefined): string | null {
  if (value === null || value === undefined || value.length === 0) return null;
  return createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 12);
}

export function createLogger(options: LoggerOptions): Logger {
  const env = options.environment ?? (process.env['NODE_ENV'] as LoggerOptions['environment']);
  const isProduction = env === 'production' || env === 'staging';
  const redactPaths = [...PII_REDACT_PATHS, ...(options.extraRedactPaths ?? [])];

  const baseOptions: PinoOptions = {
    name: options.name,
    level: options.level ?? process.env['LOG_LEVEL'] ?? 'info',
    redact: {
      paths: redactPaths,
      censor: '[REDACTED]',
      remove: false,
    },
    formatters: {
      level(label) {
        return { level: label };
      },
    },
    timestamp: pino.stdTimeFunctions.isoTime,
    base: {
      service: options.name,
      env,
    },
    ...(options.mixin !== undefined ? { mixin: options.mixin } : {}),
  };

  // An explicit destination (test seam) is mutually exclusive with a
  // transport, and takes precedence over the env-based pretty-printing.
  if (options.destination !== undefined) {
    return pino(baseOptions, options.destination);
  }

  if (isProduction) {
    return pino(baseOptions);
  }

  return pino({
    ...baseOptions,
    transport: {
      target: 'pino-pretty',
      options: {
        colorize: true,
        translateTime: 'SYS:HH:MM:ss.l',
        ignore: 'pid,hostname,service,env',
        singleLine: false,
      },
    },
  });
}
