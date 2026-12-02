/**
 * Fastify adapter options shared by main.ts and the integration-test app
 * factory, so tests resolve `req.ip` exactly as production does.
 *
 * `trustProxy` is a hop COUNT, never `true` (H-16). With `true` Fastify trusts
 * every X-Forwarded-For entry and `req.ip` becomes the left-most one, which
 * the client writes itself: rotating that header defeated every IP-keyed
 * rate limit and the old /metrics IP allowlist. With a count of N, `req.ip`
 * is the address N hops in from the socket, i.e. the entry our own edge
 * appended. Railway runs one edge proxy in front of the service, hence the
 * default of 1 (TRUST_PROXY_HOPS).
 */
import type { Env } from '@dankdash/config';

export interface ApiAdapterOptions {
  readonly logger: false;
  readonly trustProxy: number;
  readonly bodyLimit: number;
  readonly disableRequestLogging: true;
}

/** 1 MiB: webhook bodies fit comfortably. */
const BODY_LIMIT_BYTES = 1_048_576;

export function apiAdapterOptions(env: Pick<Env, 'TRUST_PROXY_HOPS'>): ApiAdapterOptions {
  return {
    logger: false, // pino is the single source of structured logs
    trustProxy: env.TRUST_PROXY_HOPS,
    bodyLimit: BODY_LIMIT_BYTES,
    disableRequestLogging: true,
  };
}
