/**
 * Nest `LoggerService` adapter over the shared pino logger (audit M-18).
 *
 * Every `new Logger(X.name)` in the API delegates to whatever instance
 * `app.useLogger(...)` installs. Installing Nest's default `ConsoleLogger`
 * meant those ~30 call sites printed objects verbatim to stdout and never
 * passed through pino's redaction paths — Veriff verification ids, payout
 * refs and raw errors went out in plaintext. This adapter routes every
 * Nest log call into the single pino instance built by `resolveLogger`, so
 * the redaction list in `@dankdash/config/logger.ts` and the ALS request
 * mixin apply uniformly.
 *
 * Call shapes supported (both are in use in the codebase):
 *   - Nest style:  `logger.log('message')`, `logger.error('message', stack)`
 *   - pino style:  `logger.warn({ orderId, err }, 'message')`
 * Nest appends the logger's context (`X.name`) as the final string
 * argument; like Nest's own ConsoleLogger we treat a trailing string as the
 * context and attach it as the `context` field.
 */
import { type Logger as PinoLogger } from '@dankdash/config';
import { type LoggerService } from '@nestjs/common';

type PinoLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';

interface NormalisedRecord {
  readonly fields: Record<string, unknown>;
  readonly message: string | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Turn a Nest `(message, ...optionalParams)` call into a pino
 * `(fields, message)` pair. Exported for unit testing.
 */
export function normaliseNestLogCall(
  level: PinoLevel,
  message: unknown,
  optionalParams: readonly unknown[],
): NormalisedRecord {
  const rest = [...optionalParams];
  let context: string | undefined;
  const last = rest[rest.length - 1];
  if (rest.length > 0 && typeof last === 'string') {
    context = last;
    rest.pop();
  }

  const fields: Record<string, unknown> = {};
  let text: string | undefined;

  if (message instanceof Error) {
    fields['err'] = message;
  } else if (isRecord(message)) {
    Object.assign(fields, message);
  } else if (typeof message === 'string') {
    text = message;
  } else if (
    typeof message === 'number' ||
    typeof message === 'boolean' ||
    typeof message === 'bigint'
  ) {
    text = String(message);
  } else if (message !== undefined && message !== null) {
    fields['value'] = message;
  }

  // pino-style `(fields, 'message')`: the first remaining string is the text.
  if (text === undefined && typeof rest[0] === 'string') {
    text = rest.shift() as string;
  }

  // Nest-style `error(message, stack)`: a remaining string is a stack trace.
  if (level === 'error' || level === 'fatal') {
    const stackIndex = rest.findIndex((param) => typeof param === 'string');
    if (stackIndex >= 0) {
      fields['stack'] = rest[stackIndex];
      rest.splice(stackIndex, 1);
    }
  }

  const extra: unknown[] = [];
  for (const param of rest) {
    if (param === undefined) continue;
    if (param instanceof Error && fields['err'] === undefined) {
      fields['err'] = param;
    } else {
      extra.push(param);
    }
  }
  if (extra.length > 0) fields['extra'] = extra;
  if (context !== undefined) fields['context'] = context;

  return { fields, message: text };
}

export class NestPinoLogger implements LoggerService {
  constructor(private readonly pino: PinoLogger) {}

  log(message: unknown, ...optionalParams: unknown[]): void {
    this.write('info', message, optionalParams);
  }

  error(message: unknown, ...optionalParams: unknown[]): void {
    this.write('error', message, optionalParams);
  }

  warn(message: unknown, ...optionalParams: unknown[]): void {
    this.write('warn', message, optionalParams);
  }

  debug(message: unknown, ...optionalParams: unknown[]): void {
    this.write('debug', message, optionalParams);
  }

  verbose(message: unknown, ...optionalParams: unknown[]): void {
    this.write('trace', message, optionalParams);
  }

  fatal(message: unknown, ...optionalParams: unknown[]): void {
    this.write('fatal', message, optionalParams);
  }

  private write(level: PinoLevel, message: unknown, optionalParams: readonly unknown[]): void {
    const { fields, message: text } = normaliseNestLogCall(level, message, optionalParams);
    if (text === undefined) {
      this.pino[level](fields);
    } else {
      this.pino[level](fields, text);
    }
  }
}
