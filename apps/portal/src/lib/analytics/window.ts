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
 * Presets snap to UTC midnights — analytics buckets use America/Chicago
 * for hour-of-day heatmaps but window endpoints are kept in UTC so URLs
 * are stable across DST transitions. Presets use a half-open range:
 * `to` is *tomorrow* 00:00 UTC so today's deliveries are included.
 */

/**
 * Compute the half-open `[from, to)` UTC window for a preset. `to` is
 * tomorrow's UTC midnight so the bucket for "today so far" lands in the
 * window — vendors expect to see partial-day numbers without having to
 * pick a custom range.
 */
export function presetWindow(days: number, now: Date): { from: string; to: string } {
  const toMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0, 0);
  const fromMs = toMs - days * 24 * 60 * 60 * 1000;
  return { from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString() };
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
