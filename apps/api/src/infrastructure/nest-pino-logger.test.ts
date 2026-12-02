/**
 * NestPinoLogger (audit M-18): Nest `Logger` call sites must land in the
 * shared pino instance so the @dankdash/config redaction list applies.
 */
import { createLogger } from '@dankdash/config';
import { ConsoleLogger, Logger } from '@nestjs/common';
import { type DestinationStream } from 'pino';
import { afterEach, describe, expect, it } from 'vitest';
import { NestPinoLogger, normaliseNestLogCall } from './nest-pino-logger.js';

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

function install(): () => Record<string, unknown>[] {
  const sink = capture();
  const pino = createLogger({
    name: 'nest-adapter-test',
    level: 'trace',
    environment: 'production',
    destination: sink.destination,
  });
  // An earlier suite in the same fork may have left Nest's boot-time log
  // buffer attached (NestFactory bufferLogs); write straight through.
  Logger.flush();
  Logger.overrideLogger(new NestPinoLogger(pino));
  return sink.lines;
}

afterEach(() => {
  Logger.overrideLogger(new ConsoleLogger());
});

describe('NestPinoLogger', () => {
  it('redacts Restricted fields logged through a contextual Nest Logger', () => {
    const lines = install();
    const logger = new Logger('DriverIdScanService');
    logger.warn(
      { orderId: 'o1', deliveryIdScanRef: 'veriff-session', dateOfBirth: '1990-01-15' },
      'Veriff webhook verification id does not match order session',
    );
    const [line] = lines();
    expect(line).toMatchObject({
      level: 'warn',
      msg: 'Veriff webhook verification id does not match order session',
      context: 'DriverIdScanService',
      orderId: 'o1',
      deliveryIdScanRef: '[REDACTED]',
      dateOfBirth: '[REDACTED]',
    });
  });

  it('maps Nest-style error(message, stack) onto msg + stack', () => {
    const lines = install();
    new Logger('Payouts').error('payout dispatch failed', 'Error: boom\n    at x');
    const [line] = lines();
    expect(line).toMatchObject({
      level: 'error',
      msg: 'payout dispatch failed',
      stack: 'Error: boom\n    at x',
      context: 'Payouts',
    });
  });

  it('serialises Error objects and maps verbose to trace', () => {
    const lines = install();
    const logger = new Logger('Ctx');
    logger.error(new Error('kaboom'));
    logger.verbose('chatty');
    const [errLine, verboseLine] = lines();
    expect((errLine?.['err'] as Record<string, unknown>)['message']).toBe('kaboom');
    expect(verboseLine).toMatchObject({ level: 'trace', msg: 'chatty', context: 'Ctx' });
  });
});

describe('normaliseNestLogCall', () => {
  it('handles a bare message with no context', () => {
    expect(normaliseNestLogCall('info', 'hello', [])).toEqual({
      fields: {},
      message: 'hello',
    });
  });

  it('collects unexpected params under extra and drops undefined', () => {
    expect(normaliseNestLogCall('info', 'm', [undefined, { a: 1 }, 'Ctx'])).toEqual({
      fields: { extra: [{ a: 1 }], context: 'Ctx' },
      message: 'm',
    });
  });

  it('attaches a trailing Error param as err', () => {
    const err = new Error('x');
    const out = normaliseNestLogCall('warn', { orderId: 'o1' }, ['msg', err, 'Ctx']);
    expect(out.message).toBe('msg');
    expect(out.fields).toEqual({ orderId: 'o1', err, context: 'Ctx' });
  });

  it('stringifies non-string primitive messages', () => {
    expect(normaliseNestLogCall('debug', 42, [])).toEqual({ fields: {}, message: '42' });
    expect(normaliseNestLogCall('fatal', undefined, ['Ctx'])).toEqual({
      fields: { context: 'Ctx' },
      message: undefined,
    });
  });
});
