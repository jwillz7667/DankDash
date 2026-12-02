/**
 * Failure taxonomy for Metrc calls.
 *
 * Every `ExternalServiceError('metrc', ...)` raised by this package
 * carries a `failureKind` in its `details`, so callers never have to
 * guess from a missing `status` whether the request reached Metrc. The
 * distinction matters because `POST /sales/v2/receipts` is not
 * idempotent upstream: re-POSTing after an ambiguous failure can create a
 * second receipt and double-deduct package inventory.
 *
 *   - `connect`          The request never left this process or never
 *                        reached Metrc (DNS failure, connection refused,
 *                        connect timeout). Safe to retry.
 *   - `unknown_outcome`  The request may have been processed: a response
 *                        timeout or socket reset after the body was sent,
 *                        a local abort mid-flight, or a 500/502/504 from
 *                        Metrc or its gateway. A writer must look up the
 *                        receipt before re-POSTing.
 *   - `retryable_status` Metrc answered with a status that means "not
 *                        processed, try later" (408/425/429/503). Safe to
 *                        retry.
 *   - `rejected`         Any other non-2xx: Metrc will keep refusing the
 *                        request until a human fixes it.
 *   - `local`            Failed before sending (input validation) or the
 *                        response could not be parsed. Not retryable.
 */
import { ExternalServiceError } from '@dankdash/types';

export type MetrcFailureKind =
  | 'connect'
  | 'unknown_outcome'
  | 'retryable_status'
  | 'rejected'
  | 'local';

/**
 * Error codes that prove the connection was never established, so the
 * request body cannot have reached Metrc. Anything outside this set
 * (ECONNRESET, UND_ERR_SOCKET, headers/body timeouts, EPIPE) is treated
 * as ambiguous: undici may have written the request before the socket
 * died.
 */
const CONNECT_ERROR_CODES: ReadonlySet<string> = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENETDOWN',
  'UND_ERR_CONNECT_TIMEOUT',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'CERT_HAS_EXPIRED',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
]);

/** Statuses where Metrc (or its edge) did not process the request. */
const RETRYABLE_STATUSES: ReadonlySet<number> = new Set([408, 425, 429, 503]);

/**
 * Walks the `cause` chain (undici and fetch nest the system error) and
 * returns the first string `code` found.
 */
export function readErrorCode(err: unknown): string | undefined {
  let current: unknown = err;
  for (let depth = 0; depth < 5 && current !== null && current !== undefined; depth += 1) {
    if (typeof current === 'object') {
      const code = (current as { code?: unknown }).code;
      if (typeof code === 'string' && code.length > 0) return code;
      current = (current as { cause?: unknown }).cause;
    } else {
      return undefined;
    }
  }
  return undefined;
}

/** Classify an error thrown by the transport (before any HTTP status exists). */
export function classifyTransportError(err: unknown): 'connect' | 'unknown_outcome' {
  const code = readErrorCode(err);
  if (code !== undefined && CONNECT_ERROR_CODES.has(code)) return 'connect';
  return 'unknown_outcome';
}

/** Classify a non-2xx HTTP status. */
export function classifyStatus(status: number): MetrcFailureKind {
  if (RETRYABLE_STATUSES.has(status)) return 'retryable_status';
  if (status >= 500) return 'unknown_outcome';
  return 'rejected';
}

/**
 * Reads the failure kind off an error. Errors that did not come from this
 * package (a bug in the caller, an unexpected throw) report `undefined` so
 * the caller decides; an `ExternalServiceError('metrc')` without a kind is
 * a locally raised validation error.
 */
export function readMetrcFailureKind(err: unknown): MetrcFailureKind | undefined {
  if (!(err instanceof ExternalServiceError)) return undefined;
  const kind = (err.details as { failureKind?: unknown }).failureKind;
  switch (kind) {
    case 'connect':
    case 'unknown_outcome':
    case 'retryable_status':
    case 'rejected':
    case 'local':
      return kind;
    default:
      return 'local';
  }
}
