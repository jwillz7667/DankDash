/**
 * Sentry event scrubber (audit L-16).
 *
 * Sentry events leave our infrastructure and land under Sentry's retention
 * policy, so they must carry strictly less than our own logs do. The key list
 * is the one pino redacts (`SENSITIVE_LEAF_KEYS` / `SENSITIVE_HEADER_NAMES`
 * from `@dankdash/config`) so the two surfaces cannot drift: adding a key to
 * the logger list scrubs it here too.
 *
 * What is removed outright (never useful enough to justify the exposure):
 *   - `request.data`         — request bodies (passwords, MFA codes, DOB).
 *   - `request.cookies`      — session cookies.
 *   - `request.query_string` — handoff / reset tokens travel in query strings.
 *     For the same reason the query and fragment are cut from `request.url`
 *     (Sentry builds it as the absolute URL including the query) and from
 *     breadcrumb `data.url`, and breadcrumb `data['http.query']` /
 *     `data['http.fragment']` are dropped.
 *   - `user` fields other than `id` (email, ip_address, username).
 *
 * Free text (`message`, exception `value`, breadcrumb `message`) cannot be
 * key-scrubbed, so any `?key=value...` query string embedded in it is
 * replaced by `?[REDACTED]`.
 *
 * What is redacted in place (recursively, by normalised key name):
 *   - `request.headers` credential and signature headers.
 *   - `extra`, `contexts`, `tags`, breadcrumb `data`, and exception
 *     mechanism `data` — any key whose normalised name matches the list.
 *
 * Key matching is case- and separator-insensitive (`date_of_birth`,
 * `dateOfBirth` and `DATE-OF-BIRTH` all match) because Sentry integrations
 * reshape keys inconsistently.
 */
import { SENSITIVE_HEADER_NAMES, SENSITIVE_LEAF_KEYS } from '@dankdash/config';
import type { Breadcrumb, Event, RequestEventData } from '@sentry/node';

type Contexts = NonNullable<Event['contexts']>;
type Tags = NonNullable<Event['tags']>;

export const SENTRY_CENSOR = '[REDACTED]';

/** Bound recursion on pathological / cyclic extras. */
const MAX_DEPTH = 12;

function normaliseKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, '');
}

const SENSITIVE_KEYS: ReadonlySet<string> = new Set(
  [...SENSITIVE_LEAF_KEYS, ...SENSITIVE_HEADER_NAMES].map(normaliseKey),
);

const SENSITIVE_HEADERS: ReadonlySet<string> = new Set(
  SENSITIVE_HEADER_NAMES.map((name) => name.toLowerCase()),
);

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEYS.has(normaliseKey(key));
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Return a deep copy of `value` with every sensitive key's value replaced by
 * the censor. Non-plain objects (Dates, Errors, class instances) are copied
 * by enumerable own properties, which is how Sentry serialises them anyway.
 */
export function scrubValue(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (depth > MAX_DEPTH) return SENTRY_CENSOR;
  if (Array.isArray(value)) {
    if (seen.has(value)) return '[Circular]';
    seen.add(value);
    return value.map((item) => scrubValue(item, depth + 1, seen));
  }
  if (typeof value === 'object' && value !== null) {
    if (seen.has(value)) return '[Circular]';
    seen.add(value);
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value)) {
      out[key] = isSensitiveKey(key) ? SENTRY_CENSOR : scrubValue(inner, depth + 1, seen);
    }
    return out;
  }
  return value;
}

function scrubRecord(value: unknown): Record<string, unknown> | undefined {
  if (!isPlainRecord(value)) return undefined;
  const scrubbed = scrubValue(value);
  /* c8 ignore next -- scrubValue maps a plain record at depth 0 to a plain record */
  return isPlainRecord(scrubbed) ? scrubbed : undefined;
}

function scrubHeaders(headers: unknown): Record<string, string> | undefined {
  if (!isPlainRecord(headers)) return undefined;
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (SENSITIVE_HEADERS.has(name.toLowerCase()) || isSensitiveKey(name)) {
      out[name] = SENTRY_CENSOR;
    } else {
      out[name] = typeof value === 'string' ? value : String(value);
    }
  }
  return out;
}

/** Cut the query string and fragment from a URL (absolute or relative). */
export function stripUrlQuery(url: string): string {
  const cut = url.search(/[?#]/);
  return cut === -1 ? url : url.slice(0, cut);
}

/** A `?k=v` / `&k=v` query string embedded in free text, up to whitespace or a quote. */
const EMBEDDED_QUERY = /\?[A-Za-z0-9_.~%-]+=[^\s"'<>`]*/g;

/** Redact query strings embedded in free text (error messages, log lines). */
export function scrubText(text: string): string {
  return text.replace(EMBEDDED_QUERY, `?${SENTRY_CENSOR}`);
}

const DROPPED_BREADCRUMB_DATA_KEYS: ReadonlySet<string> = new Set(['http.query', 'http.fragment']);

export function scrubSentryEvent<E extends Event>(event: E): E {
  const out: E = { ...event };

  if (event.request !== undefined) {
    const request: RequestEventData = { ...event.request };
    delete request.data;
    delete request.cookies;
    delete request.query_string;
    if (typeof request.url === 'string') request.url = stripUrlQuery(request.url);
    const scrubbedHeaders = scrubHeaders(event.request.headers);
    if (scrubbedHeaders === undefined) delete request.headers;
    else request.headers = scrubbedHeaders;
    out.request = request;
  }

  if (typeof event.message === 'string') {
    out.message = scrubText(event.message);
  }
  if (event.logentry !== undefined) {
    out.logentry = {
      ...event.logentry,
      ...(typeof event.logentry.message === 'string'
        ? { message: scrubText(event.logentry.message) }
        : {}),
    };
  }

  if (event.user !== undefined) {
    out.user = event.user.id !== undefined ? { id: event.user.id } : {};
  }

  if (event.extra !== undefined) {
    out.extra = scrubRecord(event.extra) ?? {};
  }
  if (event.contexts !== undefined) {
    out.contexts = (scrubRecord(event.contexts) ?? {}) as Contexts;
  }
  if (event.tags !== undefined) {
    const tags: Tags = {};
    for (const [key, value] of Object.entries(event.tags)) {
      tags[key] = isSensitiveKey(key) ? SENTRY_CENSOR : value;
    }
    out.tags = tags;
  }
  if (event.breadcrumbs !== undefined) {
    out.breadcrumbs = event.breadcrumbs.map((crumb) => scrubBreadcrumb(crumb));
  }
  if (event.exception?.values !== undefined) {
    out.exception = {
      ...event.exception,
      values: event.exception.values.map((original) => {
        const value =
          typeof original.value === 'string'
            ? { ...original, value: scrubText(original.value) }
            : original;
        const data = value.mechanism?.data;
        if (value.mechanism === undefined || data === undefined) return value;
        const scrubbed: Record<string, string | boolean> = {};
        for (const [key, inner] of Object.entries(data)) {
          scrubbed[key] = isSensitiveKey(key) ? SENTRY_CENSOR : inner;
        }
        return { ...value, mechanism: { ...value.mechanism, data: scrubbed } };
      }),
    };
  }
  return out;
}

export function scrubBreadcrumb(crumb: Breadcrumb): Breadcrumb {
  const out: Breadcrumb = { ...crumb };
  if (typeof crumb.message === 'string') out.message = scrubText(crumb.message);
  if (crumb.data === undefined) return out;
  const data = Object.fromEntries(
    Object.entries(scrubRecord(crumb.data) ?? {}).filter(
      ([key]) => !DROPPED_BREADCRUMB_DATA_KEYS.has(key),
    ),
  );
  if (typeof data['url'] === 'string') data['url'] = stripUrlQuery(data['url']);
  if (typeof data['to'] === 'string') data['to'] = stripUrlQuery(data['to']);
  if (typeof data['from'] === 'string') data['from'] = stripUrlQuery(data['from']);
  out.data = data;
  return out;
}
