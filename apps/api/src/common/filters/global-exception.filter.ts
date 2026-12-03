/**
 * Global exception filter — converts thrown errors into the standard
 * `ErrorEnvelope` shape from `openapi-excerpt.yaml`.
 *
 *   - {@link DomainError} subclasses → use their declared statusCode + code.
 *   - NestJS HttpException → preserve status; derive a stable code from the
 *     class name (`BadRequestException` -> `BAD_REQUEST`).
 *   - Anything else (including non-Error throws) → 500 INTERNAL_ERROR with
 *     no leak of the underlying message to the client.
 *
 * Every branch increments `http_exceptions_total{kind,status_family}` so
 * the metric series can drive both the dashboard breakdown (domain vs
 * http vs unhandled) and the on-call alert (`unhandled` > 0 pages). The
 * `unhandled` branch is the only one that forwards to Sentry — DomainError
 * and HttpException are *expected* application control flow, not bugs,
 * and Sentry should not page on them.
 *
 * All errors are logged once at the boundary with the request id. The
 * inbound logger (LoggingInterceptor) does NOT log errors itself to avoid
 * double-counting.
 *
 * DomainError `details` are client-facing, but some throw sites put internal
 * identifiers in them for the log (session family ids, revocation counts,
 * user ids, actor roles, the caller's role set). Those keys are stripped
 * from the response by {@link INTERNAL_DETAIL_KEYS}; the full error is still
 * logged.
 */
import { type Logger } from '@dankdash/config';
import { statusFamily, type ExceptionCounters, type SentryHandle } from '@dankdash/observability';
import {
  DomainError,
  RateLimitError,
  toErrorEnvelope,
  type ErrorDetails,
  type ErrorEnvelope,
} from '@dankdash/types';
import {
  Catch,
  HttpException,
  HttpStatus,
  type ArgumentsHost,
  type ExceptionFilter,
} from '@nestjs/common';
import { type FastifyReply, type FastifyRequest } from 'fastify';

interface RequestWithId extends FastifyRequest {
  readonly requestId?: string;
}

/**
 * Detail keys that identify internal state and must never reach a client.
 * Compared case-insensitively with `_` removed, so `family_id`, `familyId`
 * and `FAMILY_ID` all match.
 */
export const INTERNAL_DETAIL_KEYS: ReadonlySet<string> = new Set(
  [
    'familyId',
    'revokedCount',
    'userId',
    'actorRole',
    'actorUserId',
    'sessionId',
    'callerStaffRole',
  ].map(normalizeKey),
);

function normalizeKey(key: string): string {
  return key.replace(/_/gu, '').toLowerCase();
}

export function scrubDetails(details: ErrorDetails): ErrorDetails {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(details)) {
    if (!INTERNAL_DETAIL_KEYS.has(normalizeKey(key))) out[key] = value;
  }
  return out;
}

function clientEnvelope(exception: DomainError, requestId: string | undefined): ErrorEnvelope {
  const envelope = toErrorEnvelope(exception, requestId);
  return { error: { ...envelope.error, details: scrubDetails(envelope.error.details) } };
}

function classNameToCode(name: string): string {
  return name
    .replace(/Exception$/u, '')
    .replace(/([a-z])([A-Z])/gu, '$1_$2')
    .toUpperCase();
}

@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  constructor(
    private readonly logger: Logger,
    private readonly sentry: SentryHandle,
    private readonly exceptions: ExceptionCounters,
  ) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const req = http.getRequest<RequestWithId>();
    const res = http.getResponse<FastifyReply>();
    const requestId = req.requestId;

    if (exception instanceof DomainError) {
      this.exceptions.exceptionsTotal.inc({
        kind: 'domain',
        status_family: statusFamily(exception.statusCode),
      });
      this.logger.warn(
        {
          err: exception,
          code: exception.code,
          requestId,
          path: req.url,
          method: req.method,
        },
        'request failed with domain error',
      );
      // A 429 must tell the client when to come back. RateLimitGuard puts
      // the window reset in `retryAfterMs`; HTTP Retry-After is in seconds,
      // rounded up so we never advise a retry before the window resets.
      if (exception instanceof RateLimitError) {
        const retryAfterMs = exception.details['retryAfterMs'];
        if (typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs)) {
          void res.header('Retry-After', String(Math.max(1, Math.ceil(retryAfterMs / 1000))));
        }
      }
      void res.status(exception.statusCode).send(clientEnvelope(exception, requestId));
      return;
    }

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const responseBody = exception.getResponse();
      const message =
        typeof responseBody === 'string'
          ? responseBody
          : (((responseBody as { message?: unknown }).message as string | undefined) ??
            exception.message);
      const code = classNameToCode(exception.constructor.name) || 'HTTP_ERROR';
      this.exceptions.exceptionsTotal.inc({
        kind: 'http',
        status_family: statusFamily(status),
      });
      this.logger.warn(
        { err: exception, requestId, path: req.url, method: req.method, status },
        'request failed with http exception',
      );
      void res.status(status).send({
        error: {
          code,
          message,
          details: {},
          ...(requestId !== undefined ? { request_id: requestId } : {}),
        },
      });
      return;
    }

    // Anything that reaches this branch is unexpected: a non-DomainError,
    // non-HttpException value was thrown out of a handler. Page on-call.
    this.exceptions.exceptionsTotal.inc({
      kind: 'unhandled',
      status_family: '5xx',
    });
    this.sentry.captureException(exception, {
      requestId,
      path: req.url,
      method: req.method,
    });
    this.logger.error(
      { err: exception, requestId, path: req.url, method: req.method },
      'unhandled exception',
    );
    void res.status(HttpStatus.INTERNAL_SERVER_ERROR).send({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'An unexpected error occurred',
        details: {},
        ...(requestId !== undefined ? { request_id: requestId } : {}),
      },
    });
  }
}
