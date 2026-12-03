/**
 * Connection-time auth middleware for every Socket.io namespace.
 *
 * Socket.io middleware runs once per connection, before any event listeners
 * fire. We verify the JWT and stash the typed claims on `socket.data` so
 * downstream handlers can read identity without re-verifying. A failure
 * here calls `next(err)` which Socket.io translates to a
 * `connect_error` on the client side — the client never sees a connected
 * socket.
 *
 * Token sources (checked in order):
 *   1. `socket.handshake.auth.token` — the canonical place per Socket.io
 *      docs; iOS and the vendor portal both use this.
 *   2. `Authorization: Bearer <token>` header — fallback for the
 *      Node-based test harness and any HTTP-style client.
 *
 * The auth middleware does NOT enforce role-by-namespace beyond a
 * basic check (e.g. /driver requires `role === 'driver'`); finer-grained
 * authorization (which driver, which dispensary) is the responsibility
 * of the per-namespace join handlers, which consult the membership
 * repository.
 *
 * Session lifetime (M-6), applied on every namespace:
 *   - a revoked session (logout, refresh reuse, password reset, MFA change)
 *     cannot connect;
 *   - a privileged role (manager / owner / admin / superadmin) without the
 *     `otp` authentication method cannot connect (H-15, mirrors the API);
 *   - the socket joins `session:<sid>` so a `session_revoked` control
 *     message drops it, and it is disconnected when its token (or, for a
 *     socket ticket, the backing access token) expires.
 *
 * Connect-window race (M-6): an eviction is a room broadcast, and a room
 * broadcast only reaches sockets that have finished connecting. A
 * `session_revoked` / `staff_removed` published after the middleware's
 * lookup but before the namespace's `connection` handler would therefore be
 * missed. Every namespace calls {@link revalidateAfterJoin} at the end of
 * its connection handler, once the socket is connected and in all its
 * eviction rooms: the revocation is then seen either by that second lookup
 * (it committed before the read) or by the room broadcast (it is published
 * after the join, because the API publishes only after commit).
 */
import { AuthError, ConfigError, ForbiddenError } from '@dankdash/types';
import { sessionRoom } from './rooms.js';
import type { RealtimeAccessTokenClaims, RealtimeJwtVerifier } from '../auth/jwt.js';
import type { Logger } from '@dankdash/config';
import type { Namespace, Socket } from 'socket.io';

/**
 * Socket.io's middleware `next(err)` accepts an Error-with-optional-data
 * object — the v4 type is exported from `socket.io/dist/namespace` but that
 * subpath is not part of the package's public `exports` map. Defining the
 * shape locally keeps us on the stable surface and avoids subpath churn.
 * The DomainError itself carries `data`, so no built-in Error is built.
 */
type ExtendedError = (AuthError | ForbiddenError) & { data?: unknown };

export type AllowedRole = 'customer' | 'vendor' | 'driver';

export interface AuthenticatedSocketData {
  readonly claims: RealtimeAccessTokenClaims;
  /** Resolved at middleware time — vendor + driver namespaces use this. */
  readonly namespaceRole: AllowedRole;
}

const VENDOR_ROLES = new Set(['budtender', 'manager', 'owner']);
const DRIVER_ROLE = 'driver';
const PRIVILEGED_ROLES = new Set(['manager', 'owner', 'admin', 'superadmin']);
/** setTimeout's ceiling; tokens never live this long, but clamp anyway. */
const MAX_TIMER_MS = 2_147_483_647;

/** Session-revocation lookup (backed by the `sessions` table). */
export interface SessionRevocationLookup {
  isSessionRevoked(sessionId: string, userId: string): Promise<boolean>;
}

export interface AuthMiddlewareOptions {
  readonly verifier: RealtimeJwtVerifier;
  readonly allowedRole: AllowedRole;
  readonly logger: Logger;
  readonly sessions: SessionRevocationLookup;
  /** Clock injection for tests. */
  readonly now?: () => number;
}

export function createAuthMiddleware(options: AuthMiddlewareOptions) {
  const now = options.now ?? ((): number => Date.now());
  return (socket: Socket, next: (err?: ExtendedError) => void): void => {
    authenticate(socket, options)
      .then((claims) => {
        const data: AuthenticatedSocketData = {
          claims,
          namespaceRole: options.allowedRole,
        };
        // socket.data is `Record<string, unknown>` at the framework level; we
        // narrow on read through `getSocketData`. Assignment must merge so
        // a subsequent middleware (rate-limit, audit) can hang its own keys.
        Object.assign(socket.data, data);
        void socket.join(sessionRoom(claims.sid));
        scheduleExpiry(socket, claims, now, options.logger);
        next();
      })
      .catch((err: unknown) => {
        rejectConnection(socket, err, options.logger, next);
      });
  };
}

async function authenticate(
  socket: Socket,
  options: AuthMiddlewareOptions,
): Promise<RealtimeAccessTokenClaims> {
  const token = extractToken(socket);
  if (token === null) {
    throw new AuthError('UNAUTHENTICATED', 'missing auth token');
  }
  const claims = options.verifier.verify(token);
  enforceRole(options.allowedRole, claims.role);
  if (PRIVILEGED_ROLES.has(claims.role) && !claims.amr.includes('otp')) {
    throw new ForbiddenError('multi-factor authentication is required for this role', {
      reason: 'MFA_ENROLLMENT_REQUIRED',
    });
  }
  if (await options.sessions.isSessionRevoked(claims.sid, claims.sub)) {
    throw new AuthError('TOKEN_REVOKED', 'session has been revoked');
  }
  return claims;
}

export interface RevalidateOptions {
  readonly sessions: SessionRevocationLookup;
  readonly logger: Logger;
  /**
   * Namespace-specific re-check run after the session check, e.g. the vendor
   * memberships the socket joined. Resolving false disconnects the socket.
   */
  readonly stillAuthorized?: () => Promise<boolean>;
}

/**
 * Re-runs the revocation (and optional authorization) lookup once the
 * socket is connected and has joined its eviction rooms; disconnects on a
 * revoked session, a lost authorization, or a lookup failure (fail
 * closed). See the module comment for why this closes the connect window.
 */
export function revalidateAfterJoin(socket: Socket, options: RevalidateOptions): void {
  const { claims } = getSocketData(socket);
  const check = async (): Promise<'ok' | 'revoked' | 'unauthorized'> => {
    if (await options.sessions.isSessionRevoked(claims.sid, claims.sub)) return 'revoked';
    if (options.stillAuthorized !== undefined && !(await options.stillAuthorized())) {
      return 'unauthorized';
    }
    return 'ok';
  };
  check()
    .then((outcome) => {
      if (outcome === 'ok') return;
      options.logger.info(
        {
          event: 'realtime.auth.revalidate_failed',
          reason: outcome,
          userId: claims.sub,
          socketId: socket.id,
          namespace: socket.nsp.name,
        },
        'realtime: access lost while connecting; disconnecting socket',
      );
      socket.disconnect(true);
    })
    .catch((err: unknown) => {
      options.logger.error(
        {
          event: 'realtime.auth.revalidate_error',
          userId: claims.sub,
          socketId: socket.id,
          namespace: socket.nsp.name,
          err: err instanceof Error ? err.message : String(err),
        },
        'realtime: post-connect revalidation failed; disconnecting socket',
      );
      socket.disconnect(true);
    });
}

/** Drops the socket when its credential lapses (M-6). */
function scheduleExpiry(
  socket: Socket,
  claims: RealtimeAccessTokenClaims,
  now: () => number,
  logger: Logger,
): void {
  const ms = Math.min(Math.max(claims.sessionExpiresAt * 1000 - now(), 0), MAX_TIMER_MS);
  const timer = setTimeout(() => {
    logger.info(
      { event: 'realtime.auth.expired', userId: claims.sub, socketId: socket.id },
      'realtime: token expired; disconnecting socket',
    );
    socket.disconnect(true);
  }, ms);
  timer.unref();
  socket.once('disconnect', () => {
    clearTimeout(timer);
  });
}

function rejectConnection(
  socket: Socket,
  err: unknown,
  logger: Logger,
  next: (err?: ExtendedError) => void,
): void {
  const failure =
    err instanceof AuthError || err instanceof ForbiddenError
      ? err
      : new AuthError('TOKEN_INVALID', 'unauthenticated', {}, err);
  // Log at info — auth failures are routine (expired tokens, dropped
  // sessions). The detail goes into the structured fields so a real
  // attack pattern still shows up under aggregation.
  logger.info(
    {
      event: 'realtime.auth.rejected',
      code: failure.code,
      remoteAddress: socket.handshake.address,
      namespace: socket.nsp.name,
    },
    'realtime: auth rejected',
  );
  next(toExtendedError(failure));
}

export function getSocketData(socket: Socket): AuthenticatedSocketData {
  const data = socket.data as Partial<AuthenticatedSocketData>;
  const { claims, namespaceRole } = data;
  if (claims === undefined || namespaceRole === undefined) {
    // Reaching this branch means the auth middleware was bypassed —
    // a programming error in the namespace wiring. Surface as an
    // explicit error rather than `null`-cascading into broken authz.
    throw new ConfigError(
      'CONFIG_INVALID',
      'socket.data missing auth claims — auth middleware not installed?',
    );
  }
  return { claims, namespaceRole };
}

function extractToken(socket: Socket): string | null {
  const handshakeAuth = socket.handshake.auth as Record<string, unknown>;
  const authToken = handshakeAuth['token'];
  if (typeof authToken === 'string' && authToken.length > 0) return authToken;
  const header = socket.handshake.headers['authorization'];
  if (typeof header === 'string' && header.startsWith('Bearer ')) {
    return header.slice('Bearer '.length).trim();
  }
  return null;
}

function enforceRole(allowed: AllowedRole, claimRole: string): void {
  if (allowed === 'driver') {
    if (claimRole !== DRIVER_ROLE) {
      throw new ForbiddenError('role not permitted on /driver', { claimRole });
    }
    return;
  }
  if (allowed === 'vendor') {
    if (!VENDOR_ROLES.has(claimRole)) {
      throw new ForbiddenError('role not permitted on /vendor', { claimRole });
    }
    return;
  }
  // 'customer' namespace is the broadest — any non-driver, non-admin role
  // we recognize today maps to a customer experience. Admin roles can
  // observe via tooling, not this socket.
  if (claimRole === 'driver') {
    throw new ForbiddenError('driver role must use /driver namespace', { claimRole });
  }
}

function toExtendedError(err: AuthError | ForbiddenError): ExtendedError {
  // A ForbiddenError may carry a more specific machine code in
  // details.reason (e.g. MFA_ENROLLMENT_REQUIRED); surface it to the client.
  // Socket.io sends only `message` and `data` to the client, never details.
  const reason = err.details['reason'];
  return Object.assign(err, { data: { code: typeof reason === 'string' ? reason : err.code } });
}

/**
 * Resolves the configured Namespace by name. Tiny wrapper so test code
 * can pull the same handle without reaching into io.of('/customer').
 */
export function namespace(io: { of(name: string): Namespace }, name: string): Namespace {
  return io.of(name);
}
