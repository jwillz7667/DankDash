import { ValidationError } from '@dankdash/types';
import { afterEach, describe, expect, it } from 'vitest';
import { advanceTime, freezeTime, MN_TIMEZONE, unfreezeTime } from '../src/time.js';

afterEach(() => {
  unfreezeTime();
});

describe('time helpers', () => {
  it('freezes the clock at a string or Date and advances it on demand', () => {
    const frozen = freezeTime('2026-02-14T14:30:00-06:00');
    expect(Date.now()).toBe(frozen.getTime());
    advanceTime(60_000);
    expect(Date.now()).toBe(frozen.getTime() + 60_000);

    const again = new Date('2026-03-08T08:00:00.000Z');
    expect(freezeTime(again)).toBe(again);
    expect(new Date().toISOString()).toBe('2026-03-08T08:00:00.000Z');
  });

  it('rejects an unparseable instant with a ValidationError', () => {
    expect(() => freezeTime('not a date')).toThrow(ValidationError);
  });

  it('names the business timezone', () => {
    expect(MN_TIMEZONE).toBe('America/Chicago');
  });
});
