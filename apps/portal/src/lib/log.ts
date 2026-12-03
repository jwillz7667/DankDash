/**
 * Structured logger for the portal (server, edge middleware and browser).
 *
 * CLAUDE.md forbids `console.log` and silent catches; the backend uses pino,
 * but pino does not run in the edge runtime or the browser, both of which
 * the portal ships code to. This logger emits one JSON object per line with
 * `level`, `msg`, `scope`, `time` and the caller's context. Values under
 * credential-like keys (tokens, passwords, secrets, cookies, authorization
 * headers, handoff/ticket/otp values) are replaced with `[REDACTED]` at any
 * depth, mirroring the intent of the pino redaction paths in
 * `packages/config/src/logger.ts`. Error objects are reduced to
 * `{ name, message, code, status }` so stack traces or envelopes carrying
 * request bodies never reach the log line.
 *
 * Output goes through `console.warn` / `console.error` (the only console
 * methods the lint config allows). On Vercel/Railway both land in the log
 * drain as structured JSON.
 */

export type LogLevel = 'info' | 'warn' | 'error';

export type LogContext = Readonly<Record<string, unknown>>;

export interface Logger {
  info(msg: string, context?: LogContext): void;
  warn(msg: string, context?: LogContext): void;
  error(msg: string, context?: LogContext): void;
}

const REDACTED = '[REDACTED]';
const MAX_DEPTH = 4;

/**
 * Key fragments (lower-cased, matched as substrings) whose values must never
 * be logged. Append-only.
 */
const SENSITIVE_KEY_FRAGMENTS: readonly string[] = [
  'token',
  'password',
  'secret',
  'cookie',
  'authorization',
  'handoff',
  'ticket',
  'otp',
  'mfacode',
  'dob',
  'dateofbirth',
  'documentnumber',
  'licensenumber',
];

function isSensitiveKey(key: string): boolean {
  const lower = key.toLowerCase();
  return SENSITIVE_KEY_FRAGMENTS.some((fragment) => lower.includes(fragment));
}

export function sanitizeForLog(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Error) {
    const record = value as Error & { code?: unknown; status?: unknown; statusCode?: unknown };
    return {
      name: value.name,
      message: value.message,
      ...(typeof record.code === 'string' ? { code: record.code } : {}),
      ...(typeof record.status === 'number' ? { status: record.status } : {}),
      ...(typeof record.statusCode === 'number' ? { statusCode: record.statusCode } : {}),
    };
  }
  if (depth >= MAX_DEPTH) return '[Truncated]';
  if (Array.isArray(value)) return value.map((item) => sanitizeForLog(item, depth + 1));
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      out[key] = isSensitiveKey(key) ? REDACTED : sanitizeForLog(inner, depth + 1);
    }
    return out;
  }
  return typeof value === 'symbol' ? value.toString() : '[Function]';
}

function emit(level: LogLevel, scope: string, msg: string, context: LogContext | undefined): void {
  const line = JSON.stringify({
    level,
    time: new Date().toISOString(),
    service: 'portal',
    scope,
    msg,
    ...(context !== undefined ? (sanitizeForLog(context) as Record<string, unknown>) : {}),
  });
  if (level === 'error') {
    console.error(line);
  } else {
    console.warn(line);
  }
}

export function createLogger(scope: string): Logger {
  return {
    info(msg, context) {
      emit('info', scope, msg, context);
    },
    warn(msg, context) {
      emit('warn', scope, msg, context);
    },
    error(msg, context) {
      emit('error', scope, msg, context);
    },
  };
}
