/**
 * Sale-hours rule — Minn. Stat. § 342.27, subd. (d).
 *
 * Thin adapter over `@dankdash/dispensaries`'s `effectiveWindowFor`. The
 * statute caps sales at 08:00–02:00 local; the shared hours engine handles
 * the cross-midnight close, DST, and state-cap intersection. This file
 * supplies the MN state cap, packages the result as a `RuleResult`, and
 * preserves the `details` payload shape that the iOS preview client
 * already reads.
 */
import {
  effectiveWindowFor,
  lookupHoursForDay,
  type EffectiveWindow,
} from '@dankdash/dispensaries';
import { DateTime } from 'luxon';
import { MN_SALES_HOURS } from '../constants.js';
import type { DayHours, EvaluationContext, RuleResult } from '../types.js';

export function checkHours(ctx: EvaluationContext, now: Date): RuleResult {
  const zone = ctx.dispensary.timezone;
  const localNow = DateTime.fromJSDate(now, { zone });
  if (!localNow.isValid) {
    return {
      rule: 'hours',
      passed: false,
      details: { reason: 'invalid_timezone', timezone: zone },
    };
  }

  const startOfToday = localNow.startOf('day');
  const startOfYesterday = startOfToday.minus({ days: 1 });

  const todayHours = lookupHoursForDay(ctx.dispensary.hoursJson, startOfToday);
  const yesterdayHours = lookupHoursForDay(ctx.dispensary.hoursJson, startOfYesterday);

  const todayWindow = effectiveWindowFor(ctx.dispensary.hoursJson, startOfToday, MN_SALES_HOURS);
  const yesterdayWindow = effectiveWindowFor(
    ctx.dispensary.hoursJson,
    startOfYesterday,
    MN_SALES_HOURS,
  );

  const inToday = todayWindow !== null && inWindow(localNow, todayWindow);
  const inYesterday = yesterdayWindow !== null && inWindow(localNow, yesterdayWindow);
  const passed = inToday || inYesterday;

  return {
    rule: 'hours',
    passed,
    details: {
      localNow: localNow.toISO(),
      timezone: zone,
      todayWindow: windowToDetails(todayWindow, todayHours),
      yesterdayWindow: windowToDetails(yesterdayWindow, yesterdayHours),
    },
  };
}

function inWindow(t: DateTime, window: EffectiveWindow): boolean {
  return t >= window.open && t < window.close;
}

function windowToDetails(
  window: EffectiveWindow | null,
  hours: DayHours | null,
): Record<string, unknown> {
  if (window === null) {
    return { effective: null, declared: hours };
  }
  return {
    effective: { open: window.open.toISO(), close: window.close.toISO() },
    declared: hours,
  };
}

/**
 * Sale-hours rule for a scheduled ("schedule for later") order.
 *
 * The spec lists sale hours as an order-creation guard, and the checkout
 * charges the customer when the order is placed. The statute's sale-time
 * window (Minn. Stat. § 342.27, subd. (d)) is therefore applied at BOTH
 * instants, the strictest reading:
 *
 *   - `now` (placement): a 03:00 order for a 10:00 delivery is rejected,
 *     because the sale (and the payment) would happen at 03:00;
 *   - `scheduledFor` (fulfillment): a midday order for a 03:00 delivery is
 *     rejected, because the transfer would happen at 03:00.
 *
 * The result keeps the single `hours` rule id. Top-level `details` describe
 * the fulfillment instant (the shape existing readers already know), plus
 * `placement` (the same detail shape at `now`, with its own `passed`) and
 * `failedAt` listing which instants failed.
 */
export function checkHoursForScheduledOrder(
  ctx: EvaluationContext,
  now: Date,
  scheduledFor: Date,
): RuleResult {
  const placement = checkHours(ctx, now);
  const fulfillment = checkHours(ctx, scheduledFor);
  const failedAt: ('placement' | 'fulfillment')[] = [];
  if (!placement.passed) failedAt.push('placement');
  if (!fulfillment.passed) failedAt.push('fulfillment');
  return {
    rule: 'hours',
    passed: failedAt.length === 0,
    details: {
      ...fulfillment.details,
      placement: { passed: placement.passed, ...placement.details },
      failedAt,
    },
  };
}
