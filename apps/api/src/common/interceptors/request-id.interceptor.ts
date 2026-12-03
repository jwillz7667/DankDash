/**
 * Attach a stable request id to every inbound request and echo it back as
 * the `X-Request-Id` response header. If the caller already supplied one
 * (load balancer, mobile client, frontend), prefer that value so traces can
 * be stitched across systems. Otherwise mint a UUIDv7 — time-sortable and
 * cheap to filter on in pino-formatted log streams.
 *
 * The id is also surfaced on every error envelope by GlobalExceptionFilter
 * via `req.requestId`, and pushed onto the AsyncLocalStorage request
 * context (via `enterRequestContext`) so deep code paths can read it
 * without threading the request through every signature. The pino mixin
 * in `@dankdash/observability` reads the ALS context for every log
 * record.
 *
 * The interceptor also lifts the OTel trace/span ids onto the same
 * context when an active span exists. The OTel HTTP instrumentation
 * starts a server span before our interceptor runs, so the ids are
 * available by the time `intercept` fires. Without this, log records
 * have `request_id` but not `trace_id`, and stitching to Tempo traces
 * gets harder.
 */
import { enterRequestContext } from '@dankdash/observability';
import {
  Injectable,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import { trace } from '@opentelemetry/api';
import { type FastifyReply, type FastifyRequest } from 'fastify';
import { type Observable } from 'rxjs';
import { uuidv7 } from 'uuidv7';

const HEADER = 'x-request-id';

/**
 * Infra Info (audit): a caller-supplied id is echoed into a response header,
 * every log line and every error envelope, so it is only trusted when it is
 * short and made of token characters. Anything else (oversized, CR/LF,
 * spaces, quotes, non-ASCII) is replaced by a fresh UUIDv7.
 */
export const MAX_INCOMING_REQUEST_ID_LENGTH = 128;
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]+$/;

export function acceptIncomingRequestId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (value.length === 0 || value.length > MAX_INCOMING_REQUEST_ID_LENGTH) return null;
  return REQUEST_ID_PATTERN.test(value) ? value : null;
}

interface RequestWithId extends FastifyRequest {
  requestId?: string;
}

@Injectable()
export class RequestIdInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const req = context.switchToHttp().getRequest<RequestWithId>();
    const res = context.switchToHttp().getResponse<FastifyReply>();
    const id = acceptIncomingRequestId(req.headers[HEADER]) ?? uuidv7();
    req.requestId = id;
    void res.header('X-Request-Id', id);

    const span = trace.getActiveSpan();
    const spanCtx = span?.spanContext();
    enterRequestContext({
      requestId: id,
      ...(spanCtx !== undefined ? { traceId: spanCtx.traceId, spanId: spanCtx.spanId } : {}),
    });

    return next.handle();
  }
}
