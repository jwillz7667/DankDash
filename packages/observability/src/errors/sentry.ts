/**
 * Sentry initialization for Node runtimes.
 *
 * Init is env-gated: when `SENTRY_DSN` is unset, `initSentry` returns
 * a no-op handle so test runs and local dev do not depend on a
 * Sentry project. When set, the SDK starts with the standard Node
 * integrations and a sampling rate suitable for the runtime
 * (`tracesSampleRate` low — we already have OTel traces; Sentry only
 * needs the error path).
 *
 * `sendDefaultPii` is pinned to `false` explicitly (not left to the SDK
 * default, which has flipped between majors) so cookies, IPs and user
 * identifiers are never attached by integrations.
 *
 * `beforeSend` and `beforeSendTransaction` run every event through
 * `scrubSentryEvent` (see ./scrub.ts) — request bodies, cookies and query
 * strings are dropped, credential/signature headers and any extra/context key
 * on the shared pino redaction list are censored — and then attach the
 * ALS-bound `requestId` / `userId` / `dispensaryId` tags. `beforeBreadcrumb`
 * scrubs breadcrumb data with the same list.
 */
import * as Sentry from '@sentry/node';
import { getRequestContext } from '../context/als.js';
import { scrubBreadcrumb, scrubSentryEvent } from './scrub.js';

export interface SentryInitConfig {
  readonly dsn?: string;
  readonly serviceName: 'api' | 'realtime' | 'workers';
  readonly serviceVersion: string;
  readonly environment: 'development' | 'test' | 'staging' | 'production';
  /** Defaults to 0.0 — OTel handles traces; Sentry is errors-only. */
  readonly tracesSampleRate?: number;
  /**
   * Test seam. When set, overrides the SDK's default HTTP transport so a
   * unit test can exercise the real `Sentry.init` path without making any
   * outbound network call (a real flush is non-deterministic and, behind a
   * TLS-intercepting egress proxy, surfaces a transport rejection that has
   * nothing to do with the code under test). Production never sets this —
   * the SDK's default Node HTTP transport is used.
   */
  readonly transport?: Sentry.NodeOptions['transport'];
}

export interface SentryHandle {
  readonly captureException: (err: unknown, extra?: Record<string, unknown>) => void;
  readonly close: (timeoutMs: number) => Promise<boolean>;
  readonly initialized: boolean;
}

const NOOP_HANDLE: SentryHandle = {
  captureException: (_err: unknown, _extra?: Record<string, unknown>): void => {
    void _err;
    void _extra;
  },
  close: (_timeoutMs: number): Promise<boolean> => {
    void _timeoutMs;
    return Promise.resolve(true);
  },
  initialized: false,
};

export function initSentry(config: SentryInitConfig): SentryHandle {
  if (config.dsn === undefined || config.dsn.length === 0) {
    return NOOP_HANDLE;
  }

  Sentry.init({
    dsn: config.dsn,
    environment: config.environment,
    release: `dankdash-${config.serviceName}@${config.serviceVersion}`,
    serverName: `dankdash-${config.serviceName}`,
    tracesSampleRate: config.tracesSampleRate ?? 0,
    sendDefaultPii: false,
    ...(config.transport !== undefined ? { transport: config.transport } : {}),
    beforeBreadcrumb(breadcrumb) {
      return scrubBreadcrumb(breadcrumb);
    },
    beforeSendTransaction(event) {
      return scrubSentryEvent(event);
    },
    beforeSend(rawEvent) {
      const event = scrubSentryEvent(rawEvent);
      const ctx = getRequestContext();
      if (ctx === undefined) return event;
      const tags: Record<string, string | number | boolean | bigint | symbol | null | undefined> = {
        ...(event.tags ?? {}),
      };
      tags['request_id'] = ctx.requestId;
      if (ctx.traceId !== undefined) tags['trace_id'] = ctx.traceId;
      if (ctx.userId !== undefined) tags['user_id'] = ctx.userId;
      if (ctx.dispensaryId !== undefined) tags['dispensary_id'] = ctx.dispensaryId;
      return { ...event, tags };
    },
  });

  return {
    captureException: (err, extra) => {
      Sentry.captureException(err, extra !== undefined ? { extra } : undefined);
    },
    close: (timeoutMs) => Sentry.close(timeoutMs),
    initialized: true,
  };
}
