/**
 * `callbackUrl` sanitizer (audit H-17).
 *
 * The login page threads `?callbackUrl=` into the client form, which
 * navigates there after `signIn(..., { redirect: false })`. Auth.js's own
 * safe-redirect callback never runs on that path, so the value has to be
 * checked here, on both sides of the RSC boundary:
 *
 *   - the login page (server) sanitizes before rendering the form, and
 *   - the login form (client) sanitizes again before `router.replace`, so a
 *     prop that somehow bypasses the page still cannot navigate off-origin.
 *
 * Only a same-origin absolute path is accepted: it must start with exactly
 * one `/`. `//evil.com` and `/\evil.com` are protocol-relative to a browser
 * (backslash is normalized to slash for http(s) URLs), and `javascript:` /
 * `https:` URLs do not start with `/` at all. Control characters and
 * whitespace are rejected outright because browsers strip tab/CR/LF from
 * URLs, which would turn `/\t/evil.com` into `//evil.com` after the check.
 * As a final guard the value is resolved against a sentinel origin and
 * must stay on it.
 *
 * Anything else falls back to the dashboard. The function is pure and
 * framework-free so it is importable from server and client code alike.
 */

export const DEFAULT_CALLBACK_PATH = '/dashboard';

const MAX_CALLBACK_LENGTH = 2048;
const SENTINEL_ORIGIN = 'https://portal.invalid';
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const CONTROL_OR_SPACE = /[\u0000- \u007f-\u009f]/u;

export function sanitizeCallbackPath(
  raw: unknown,
  fallback: string = DEFAULT_CALLBACK_PATH,
): string {
  return isSafeCallbackPath(raw) ? raw : fallback;
}

export function isSafeCallbackPath(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  if (raw.length === 0 || raw.length > MAX_CALLBACK_LENGTH) return false;
  if (!raw.startsWith('/')) return false;
  const second = raw.charAt(1);
  if (second === '/' || second === '\\') return false;
  if (CONTROL_OR_SPACE.test(raw)) return false;
  if (raw.includes('\\')) return false;
  if (!URL.canParse(raw, SENTINEL_ORIGIN)) return false;
  return new URL(raw, SENTINEL_ORIGIN).origin === SENTINEL_ORIGIN;
}
