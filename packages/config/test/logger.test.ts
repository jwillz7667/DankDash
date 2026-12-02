/**
 * Redaction tests for createLogger.
 *
 * Asserts the production-mode JSON logger censors Restricted/credential
 * values at the depths they realistically appear: at the root, one level
 * deep (`user.dob`), and two levels deep — the `err.details.<key>` shape the
 * GlobalExceptionFilter logs when a DomainError carries a context bag, and
 * nested compliance contexts (`context.user.dateOfBirth`). pino's `*`
 * wildcard only matches one segment, so depth coverage is the crux of the
 * fix. Non-sensitive fields must still pass through untouched.
 */
import { type DestinationStream } from 'pino';
import { describe, expect, it } from 'vitest';
import { createLogger, logFingerprint } from '../src/logger.js';

const CENSOR = '[REDACTED]';

function capture(): { destination: DestinationStream; lines: () => Record<string, unknown>[] } {
  const raw: string[] = [];
  return {
    destination: {
      write(chunk: string): void {
        raw.push(chunk);
      },
    },
    lines: () =>
      raw
        .join('')
        .split('\n')
        .filter((l) => l.length > 0)
        .map((l) => JSON.parse(l) as Record<string, unknown>),
  };
}

function logOne(payload: Record<string, unknown>): Record<string, unknown> {
  const sink = capture();
  const logger = createLogger({
    name: 'test',
    environment: 'production',
    destination: sink.destination,
  });
  logger.info(payload, 'msg');
  const [line] = sink.lines();
  if (line === undefined) throw new Error('no log line captured');
  return line;
}

describe('createLogger redaction', () => {
  it('censors a Restricted value at the root', () => {
    const line = logOne({ dob: '1990-01-15', documentNumber: 'D123', mfaSecret: 's3cr3t' });
    expect(line['dob']).toBe(CENSOR);
    expect(line['documentNumber']).toBe(CENSOR);
    expect(line['mfaSecret']).toBe(CENSOR);
  });

  it('censors a Restricted value one level deep (user.dateOfBirth)', () => {
    const line = logOne({ user: { id: 'u1', dateOfBirth: '1990-01-15' } });
    const user = line['user'] as Record<string, unknown>;
    expect(user['dateOfBirth']).toBe(CENSOR);
    expect(user['id']).toBe('u1'); // non-sensitive passes through
  });

  it('censors two levels deep, covering the err.details.<key> exception shape', () => {
    const line = logOne({ err: { message: 'boom', details: { dateOfBirth: '1990-01-15' } } });
    const err = line['err'] as Record<string, unknown>;
    const details = err['details'] as Record<string, unknown>;
    expect(details['dateOfBirth']).toBe(CENSOR);
    expect(err['message']).toBe('boom');
  });

  it('censors the nested compliance context shape (context.user.dob)', () => {
    const line = logOne({ context: { user: { dob: '1990-01-15', region: 'MN' } } });
    const ctxUser = (line['context'] as Record<string, unknown>)['user'] as Record<string, unknown>;
    expect(ctxUser['dob']).toBe(CENSOR);
    expect(ctxUser['region']).toBe('MN');
  });

  it('censors the document_dob_value column and snake/camel variants at depth', () => {
    const line = logOne({
      row: {
        document_dob_value: '1990-01-15',
        license_number_hash: 'abc',
        mfa_secret_enc: 'enc',
        bank_name: 'First Bank',
      },
    });
    const row = line['row'] as Record<string, unknown>;
    expect(row['document_dob_value']).toBe(CENSOR);
    expect(row['license_number_hash']).toBe(CENSOR);
    expect(row['mfa_secret_enc']).toBe(CENSOR);
    expect(row['bank_name']).toBe(CENSOR);
  });

  it('redacts authorization and cookie request headers', () => {
    const line = logOne({ req: { headers: { authorization: 'Bearer x', cookie: 'sid=1' } } });
    const headers = (line['req'] as Record<string, unknown>)['headers'] as Record<string, unknown>;
    expect(headers['authorization']).toBe(CENSOR);
    expect(headers['cookie']).toBe(CENSOR);
  });

  it('leaves non-sensitive fields untouched', () => {
    const line = logOne({ orderId: 'o1', status: 'delivered', latency_ms: 42 });
    expect(line['orderId']).toBe('o1');
    expect(line['status']).toBe('delivered');
    expect(line['latency_ms']).toBe(42);
  });

  it('constructs without throwing on the full multi-depth wildcard path set', () => {
    // fast-redact rejects some path combinations at construction; this guards
    // against a future leaf-key/prefix addition that would crash the logger.
    expect(() => createLogger({ name: 'ctor', environment: 'production' })).not.toThrow();
  });

  it('censors Restricted values five levels deep (compliance evaluation details)', () => {
    const line = logOne({
      err: {
        details: {
          evaluation: { results: { details: { dateOfBirth: '2040-01-01', rule: 'age' } } },
        },
      },
    });
    const details = (
      (
        ((line['err'] as Record<string, unknown>)['details'] as Record<string, unknown>)[
          'evaluation'
        ] as Record<string, unknown>
      )['results'] as Record<string, unknown>
    )['details'] as Record<string, unknown>;
    expect(details['dateOfBirth']).toBe(CENSOR);
    expect(details['rule']).toBe('age');
  });

  it('censors generic token / secret / session keys', () => {
    const line = logOne({
      token: 't',
      sessionToken: 'st',
      secret: 's',
      secretBase32: 'JBSW',
      result: { otpauthUrl: 'otpauth://x', tokens: { access: 'a' }, currentPassword: 'pw' },
    });
    expect(line['token']).toBe(CENSOR);
    expect(line['sessionToken']).toBe(CENSOR);
    expect(line['secret']).toBe(CENSOR);
    expect(line['secretBase32']).toBe(CENSOR);
    const result = line['result'] as Record<string, unknown>;
    expect(result['otpauthUrl']).toBe(CENSOR);
    expect(result['tokens']).toBe(CENSOR);
    expect(result['currentPassword']).toBe(CENSOR);
  });

  it('censors `code` inside a request body or notification payload only', () => {
    const line = logOne({
      req: { body: { code: '123456' } },
      notification: { payload: { code: 'reset-code' } },
      err: { code: 'MFA_NOT_ENROLLED' },
    });
    const body = (line['req'] as Record<string, unknown>)['body'] as Record<string, unknown>;
    expect(body['code']).toBe(CENSOR);
    const payload = (line['notification'] as Record<string, unknown>)['payload'] as Record<
      string,
      unknown
    >;
    expect(payload['code']).toBe(CENSOR);
    // The DomainError code is operator-facing and must survive.
    expect((line['err'] as Record<string, unknown>)['code']).toBe('MFA_NOT_ENROLLED');
  });

  it('redacts set-cookie and webhook signature headers', () => {
    const line = logOne({
      req: {
        headers: {
          'set-cookie': 'sid=1',
          'x-hmac-signature': 'sig',
          'persona-signature': 'psig',
          'aeropay-signature': 'asig',
          'content-type': 'application/json',
        },
      },
    });
    const headers = (line['req'] as Record<string, unknown>)['headers'] as Record<string, unknown>;
    expect(headers['set-cookie']).toBe(CENSOR);
    expect(headers['x-hmac-signature']).toBe(CENSOR);
    expect(headers['persona-signature']).toBe(CENSOR);
    expect(headers['aeropay-signature']).toBe(CENSOR);
    expect(headers['content-type']).toBe('application/json');
  });
});

describe('logFingerprint', () => {
  it('is stable, short and does not contain the input', () => {
    const a = logFingerprint('veriff-session-123');
    expect(a).toMatch(/^[0-9a-f]{12}$/);
    expect(logFingerprint('veriff-session-123')).toBe(a);
    expect(logFingerprint('veriff-session-124')).not.toBe(a);
  });

  it('returns null for absent values', () => {
    expect(logFingerprint(null)).toBeNull();
    expect(logFingerprint(undefined)).toBeNull();
    expect(logFingerprint('')).toBeNull();
  });
});
