/**
 * Analytics window math — server-safe. This module must NOT carry
 * `'use client'` (and must not import anything that does): the
 * /analytics server components call these functions during render, and
 * a function exported from a client module reaches the server as a
 * client *reference* whose invocation throws at runtime
 * ("Attempted to call resolveWindowFromSearchParams() from the server").
 * The client date-range picker imports from here too — plain modules
 * are usable on both sides of the RSC boundary.
 *
 * Presets snap to store-local midnights in America/Chicago (L-15). A
 * vendor's "today" is the Minnesota business day, not the UTC day: with
 * UTC midnights, "Today" started at 6 or 7 PM Central the previous
 * evening and dropped the evening rush into "yesterday". Endpoints are
 * serialized as ISO-8601 with the Chicago offset (`…T00:00:00.000-05:00`),
 * which the API accepts (`z.string().datetime({ offset: true })`). DST is
 * handled by luxon: a 7-day window that spans a transition is 7 calendar
 * days (167 or 169 hours), not 168 hours.
 *
 * Presets use a half-open range: `to` is *tomorrow* 00:00 Central so
 * today's deliveries are included.
 */
import { ConfigError } from '@dankdash/types';
import { DateTime } from 'luxon';

export const ANALYTICS_TIMEZONE = 'America/Chicago';

/**
 * Compute the half-open `[from, to)` window for a preset, in Chicago
 * local midnights. `days` counts today, so `1` is today only and `7` is
 * today plus the six prior days.
 */
export function presetWindow(days: number, now: Date): { from: string; to: string } {
  const startOfToday = DateTime.fromJSDate(now, { zone: ANALYTICS_TIMEZONE }).startOf('day');
  const to = startOfToday.plus({ days: 1 });
  const from = to.minus({ days });
  return { from: toOffsetIso(from), to: toOffsetIso(to) };
}

function toOffsetIso(value: DateTime): string {
  const iso = value.toISO({ suppressMilliseconds: false, includeOffset: true });
  if (iso === null) {
    // fromJSDate on a valid Date in a valid IANA zone is always valid;
    // a null here means the runtime lacks tz data for the zone.
    throw new ConfigError('CONFIG_INVALID', 'analytics window: time zone data unavailable', {
      zone: ANALYTICS_TIMEZONE,
      reason: value.invalidExplanation ?? 'unknown',
    });
  }
  return iso;
}

/**
 * Server-component helper — resolves the window from the page's
 * `searchParams`. Falls back to the default preset (last 7 days)
 * when the URL is bare, so the first visit doesn't redirect or
 * 400 the API.
 */
export function resolveWindowFromSearchParams(
  searchParams: { readonly from?: string | string[]; readonly to?: string | string[] },
  now: Date = new Date(),
): { from: string; to: string } {
  const fromParam = typeof searchParams.from === 'string' ? searchParams.from : undefined;
  const toParam = typeof searchParams.to === 'string' ? searchParams.to : undefined;
  if (fromParam !== undefined && toParam !== undefined && isIsoZ(fromParam) && isIsoZ(toParam)) {
    return { from: fromParam, to: toParam };
  }
  return presetWindow(7, now);
}

function isIsoZ(value: string): boolean {
  // Accept any ISO-8601 with a Z or numeric offset. We only parse the
  // surface; the API re-validates and 400s on garbage.
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/.test(value);
}
