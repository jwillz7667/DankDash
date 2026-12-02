/**
 * Structured logger for checkout-web (server and browser).
 *
 * One JSON object per line. Values under credential-like keys (the hand-off
 * token, access tokens, cookies, authorization headers) are replaced with
 * `[REDACTED]`, and any `handoff=` query value inside a string is masked, so
 * a logged URL never carries the one-shot hand-off JWT (L-9). Errors are
 * reduced to name/message/code/status.
 */

export type LogContext = Readonly<Record<string, unknown>>;

export interface Logger {
  info(msg: string, context?: LogContext): void;
  warn(msg: string, context?: LogContext): void;
  error(msg: string, context?: LogContext): void;
}

const REDACTED = '[REDACTED]';
const MAX_DEPTH = 4;
const SENSITIVE_KEY_FRAGMENTS: readonly string[] = [
  'handoff',
  'token',
  'cookie',
  'authorization',
  'password',
  'secret',
];

/** Mask the value of any `handoff=` query parameter inside a string. */
export function redactHandoff(value: string): string {
  return value.replace(/([?&]handoff=)[^&#\s]*/giu, `$1${REDACTED}`);
}

function isSensitiveKey(key: string): boolean {
  const lower = key.toLowerCase();
  return SENSITIVE_KEY_FRAGMENTS.some((fragment) => lower.includes(fragment));
}

export function sanitizeForLog(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactHandoff(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Error) {
    const record = value as Error & { code?: unknown; status?: unknown };
    return {
      name: value.name,
      message: redactHandoff(value.message),
      ...(typeof record.code === 'string' ? { code: record.code } : {}),
      ...(typeof record.status === 'number' ? { status: record.status } : {}),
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

function emit(
  level: 'info' | 'warn' | 'error',
  scope: string,
  msg: string,
  context?: LogContext,
): void {
  const line = JSON.stringify({
    level,
    time: new Date().toISOString(),
    service: 'checkout-web',
    scope,
    msg: redactHandoff(msg),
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
