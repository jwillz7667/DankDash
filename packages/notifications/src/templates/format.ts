/**
 * Currency / unit formatters shared across templates. Kept in one file
 * so a copy-formatting change (e.g. "$" → "USD $") propagates to every
 * template at once and so the snapshot tests have a single source of
 * truth for "what does `$24.99` render as".
 *
 * Currency input is always integer cents — this is the codebase-wide
 * convention (CLAUDE.md "Money, IDs, and time"). Templates never see
 * raw dollar floats.
 */

const USD_FORMATTER = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

export function formatUsdCents(amountCents: number): string {
  return USD_FORMATTER.format(amountCents / 100);
}

export function formatMilesShort(distanceMiles: number): string {
  // One decimal everywhere — matches the rest of the consumer surface
  // (cart distance pill, dispatch admin board, driver "x.x mi away").
  return `${distanceMiles.toFixed(1)} mi`;
}

export function formatMinutes(minutes: number): string {
  if (minutes <= 0) return 'less than a minute';
  if (minutes === 1) return '1 minute';
  return `${minutes} minutes`;
}

/**
 * Customer-facing order reference: `#` + `orders.short_code` (audit L-18).
 * The short code is unique per order. The previous implementation used the
 * first 8 hex characters of the UUIDv7 id, which are the timestamp prefix
 * and repeat for every order placed in the same ~65 s.
 */
export function formatOrderShort(shortCode: string): string {
  return `#${shortCode}`;
}

/** Longest person name we interpolate into an SMS. */
export const SMS_NAME_MAX = 30;

/** Anything that looks like a link: a scheme, `www.`, or a dotted host name. */
const URL_LIKE =
  /(?:[a-z][a-z0-9+.-]*:\/\/\S*|www\.\S*|\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}(?:\/\S*)?)/giu;
/** Keep letters (any script), combining marks, spaces, apostrophes, hyphens and periods. */
const DISALLOWED_SMS_CHARS = /[^\p{L}\p{M} '’.-]/gu;

/**
 * Sanitizes user-controlled free text (a driver's first name, a DBA)
 * before it goes into an SMS sent from DankDash's number (audit L-18):
 * strips anything link-like, drops characters outside a name-safe set,
 * collapses whitespace and truncates. Falls back to a neutral word when
 * nothing usable is left, so the message still reads.
 */
export function sanitizeSmsField(value: string, maxLength: number): string {
  const cleaned = value
    .replace(URL_LIKE, ' ')
    .replace(DISALLOWED_SMS_CHARS, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, maxLength)
    .trim();
  return cleaned.length > 0 ? cleaned : 'Your driver';
}

/**
 * Human-readable label for a scheduled ("schedule for later") delivery
 * window, rendered in America/Chicago — every licensed MN dispensary shares
 * that zone (mirrors `MN_DEFAULT_TIMEZONE` in @dankdash/compliance). Input is
 * an ISO-8601 instant (the order's `scheduled_for`). Example output:
 * `Thu, Jul 2 at 3:00 PM`.
 */
const SCHEDULED_WINDOW_FORMATTER = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Chicago',
  weekday: 'short',
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});

export function formatScheduledWindow(scheduledForIso: string): string {
  const parts = SCHEDULED_WINDOW_FORMATTER.formatToParts(new Date(scheduledForIso));
  const get = (type: Intl.DateTimeFormatPartTypes): string =>
    /* c8 ignore next -- the formatter is built with every part requested below */
    parts.find((p) => p.type === type)?.value ?? '';
  const weekday = get('weekday');
  const month = get('month');
  const day = get('day');
  const hour = get('hour');
  const minute = get('minute');
  const dayPeriod = get('dayPeriod');
  return `${weekday}, ${month} ${day} at ${hour}:${minute} ${dayPeriod}`;
}
