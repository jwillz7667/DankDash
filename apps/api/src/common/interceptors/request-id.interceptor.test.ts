/**
 * X-Request-Id bounds (audit Infra Info): a caller-supplied id is reused only
 * when it is short and made of token characters; anything else is replaced
 * by a server-minted UUIDv7 before it reaches headers, logs or envelopes.
 */
import { type CallHandler, type ExecutionContext } from '@nestjs/common';
import { of } from 'rxjs';
import { describe, expect, it } from 'vitest';
import {
  acceptIncomingRequestId,
  MAX_INCOMING_REQUEST_ID_LENGTH,
  RequestIdInterceptor,
} from './request-id.interceptor.js';

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function run(headerValue: string | string[] | undefined): {
  readonly requestId: string | undefined;
  readonly echoed: string | undefined;
} {
  const req: { headers: Record<string, unknown>; requestId?: string } = {
    headers: headerValue === undefined ? {} : { 'x-request-id': headerValue },
  };
  let echoed: string | undefined;
  const res = {
    header: (name: string, value: string): unknown => {
      if (name === 'X-Request-Id') echoed = value;
      return res;
    },
  };
  const context = {
    switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
  } as unknown as ExecutionContext;
  const next: CallHandler = { handle: () => of(null) };
  new RequestIdInterceptor().intercept(context, next);
  return { requestId: req.requestId, echoed };
}

describe('acceptIncomingRequestId', () => {
  it.each(['abc-123', '01935f3d-0000-7000-8000-0000000000aa', 'edge.lb_2:1-5e1b4151'])(
    'accepts the token id %s',
    (value) => {
      expect(acceptIncomingRequestId(value)).toBe(value);
    },
  );

  it.each([
    ['empty', ''],
    ['too long', 'a'.repeat(MAX_INCOMING_REQUEST_ID_LENGTH + 1)],
    ['CRLF injection', 'abc\r\nSet-Cookie: x=1'],
    ['spaces', 'abc def'],
    ['quotes', '"abc"'],
    ['non-ASCII', 'abcé'],
    ['log-forging brace', '{"level":60}'],
  ])('rejects %s', (_label, value) => {
    expect(acceptIncomingRequestId(value)).toBeNull();
  });

  it('rejects non-string header values', () => {
    expect(acceptIncomingRequestId(['a', 'b'])).toBeNull();
    expect(acceptIncomingRequestId(undefined)).toBeNull();
  });

  it('accepts an id at exactly the length bound', () => {
    const atBound = 'a'.repeat(MAX_INCOMING_REQUEST_ID_LENGTH);
    expect(acceptIncomingRequestId(atBound)).toBe(atBound);
  });
});

describe('RequestIdInterceptor', () => {
  it('reuses a well-formed caller id and echoes it', () => {
    expect(run('lb-trace-42')).toEqual({ requestId: 'lb-trace-42', echoed: 'lb-trace-42' });
  });

  it.each([
    ['missing', undefined],
    ['oversized', 'x'.repeat(4096)],
    ['header-injection', 'id\r\nX-Evil: 1'],
    ['array', ['a', 'b']],
  ])('mints a UUIDv7 when the caller id is %s', (_label, value) => {
    const { requestId, echoed } = run(value);
    expect(requestId).toMatch(UUID_V7);
    expect(echoed).toBe(requestId);
  });
});
