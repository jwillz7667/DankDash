/**
 * Realtime-service JWT verifier.
 *
 * Re-implements (rather than re-uses) the apps/api JwtService because the
 * realtime service is intentionally non-NestJS: it has no DI container,
 * no @nestjs/common types, and we do not want to drag the API's full
 * module tree into the realtime pod's bundle just to verify a token.
 *
 * The verification rules are identical to apps/api/src/modules/auth/jwt
 * — a single asymmetric algorithm derived from the provisioned public key
 * (RS256 for RSA, ES256/384/512 for EC; algorithm-confusion guard, since an
 * HMAC family is never in the allow-list), explicit issuer + audience, 30s
 * clock-skew tolerance. Drift between the two surfaces would be a latent
 * auth bypass, so the constants below mirror the API's defaults, both sides
 * derive the algorithm the same way from the same key, and the test asserts
 * that a token issued by the API verifies here.
 *
 * Two audiences are accepted (contracts doc, M-6): normal access tokens
 * (`dankdash.app`, used by iOS) and 60s socket tickets (`dankdash.socket`,
 * minted by POST /v1/auth/socket-ticket for the portal). A ticket must carry
 * `aexp`, the expiry of the access token it was exchanged for; the socket is
 * disconnected at that moment (`sessionExpiresAt`), never later than an
 * access token would have allowed.
 */
import { deriveJwsAlgorithm } from '@dankdash/config';
import { AuthError, ConfigError } from '@dankdash/types';
import jwt, { type Algorithm } from 'jsonwebtoken';

export interface RealtimeJwtConfig {
  readonly publicKeyPem: string;
  readonly issuer?: string;
  readonly audience?: string;
}

export interface RealtimeAccessTokenClaims {
  readonly sub: string;
  readonly sid: string;
  readonly role: string;
  /** Authentication methods (`pwd`, `otp`); absent claim parses as ['pwd']. */
  readonly amr: readonly string[];
  readonly iss: string;
  readonly aud: string;
  readonly iat: number;
  readonly exp: number;
  /**
   * Epoch seconds after which the socket must be dropped: `exp` for an access
   * token, `aexp` (the backing access token's expiry) for a socket ticket.
   */
  readonly sessionExpiresAt: number;
}

const DEFAULT_ISSUER = 'dankdash';
const DEFAULT_AUDIENCE = 'dankdash.app';
export const SOCKET_TICKET_AUDIENCE = 'dankdash.socket';
const CLOCK_SKEW_SECONDS = 30;

export class RealtimeJwtVerifier {
  private readonly publicKey: string;
  private readonly issuer: string;
  private readonly audience: string;
  private readonly algorithm: Algorithm;

  constructor(config: RealtimeJwtConfig) {
    this.publicKey = config.publicKeyPem;
    this.issuer = config.issuer ?? DEFAULT_ISSUER;
    this.audience = config.audience ?? DEFAULT_AUDIENCE;
    // Same derivation the API signer uses, applied to the public half — so
    // an EC-keyed deployment verifies ES256 here exactly as the API signs it.
    this.algorithm = deriveJwsAlgorithm(this.publicKey);
  }

  verify(token: string): RealtimeAccessTokenClaims {
    try {
      const decoded = jwt.verify(token, this.publicKey, {
        algorithms: [this.algorithm],
        issuer: this.issuer,
        audience: [this.audience, SOCKET_TICKET_AUDIENCE],
        clockTolerance: CLOCK_SKEW_SECONDS,
        complete: false,
      });
      if (typeof decoded === 'string') {
        throw new AuthError('TOKEN_INVALID', 'token payload is not a json object');
      }
      const claims = decoded as Record<string, unknown>;
      const sub = claims['sub'];
      const sid = claims['sid'];
      const role = claims['role'];
      const iat = claims['iat'];
      const exp = claims['exp'];
      if (
        typeof sub !== 'string' ||
        typeof sid !== 'string' ||
        typeof role !== 'string' ||
        typeof iat !== 'number' ||
        typeof exp !== 'number'
      ) {
        throw new AuthError('TOKEN_INVALID', 'token claims are malformed');
      }
      const aud = claims['aud'];
      const isTicket = aud === SOCKET_TICKET_AUDIENCE;
      const aexp = claims['aexp'];
      if (isTicket && typeof aexp !== 'number') {
        throw new AuthError('TOKEN_INVALID', 'socket ticket is missing aexp');
      }
      return {
        sub,
        sid,
        role,
        amr: parseAmr(claims['amr']),
        iss: this.issuer,
        aud: isTicket ? SOCKET_TICKET_AUDIENCE : this.audience,
        iat,
        exp,
        sessionExpiresAt: isTicket && typeof aexp === 'number' ? Math.min(aexp, exp + 3600) : exp,
      };
    } catch (err) {
      if (err instanceof AuthError) throw err;
      if (err instanceof jwt.TokenExpiredError) {
        throw new AuthError('TOKEN_EXPIRED', 'access token has expired', {}, err);
      }
      if (err instanceof jwt.NotBeforeError) {
        throw new AuthError('TOKEN_INVALID', 'access token not yet valid', {}, err);
      }
      throw new AuthError('TOKEN_INVALID', 'access token verification failed', {}, err);
    }
  }
}

function parseAmr(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return ['pwd'];
  const out = (value as readonly unknown[]).filter((v): v is string => v === 'pwd' || v === 'otp');
  return out.length === 0 ? ['pwd'] : [...new Set(out)];
}

/**
 * Decodes a base64-encoded PEM into the raw PEM string the verifier
 * expects. Errors carry context so a bad env var produces a useful
 * boot failure rather than a cryptic "PEM_read_bio" deep in jsonwebtoken.
 * Accepts either an SPKI public key (`BEGIN PUBLIC KEY`, the format the API
 * exports for both RSA and EC) or a legacy PKCS#1 RSA public key.
 */
export function decodePublicKey(base64Pem: string): string {
  const pem = Buffer.from(base64Pem, 'base64').toString('utf-8');
  if (!pem.includes('BEGIN PUBLIC KEY') && !pem.includes('BEGIN RSA PUBLIC KEY')) {
    throw new ConfigError(
      'CONFIG_INVALID',
      'JWT_PUBLIC_KEY_BASE64 must decode to a PEM-formatted public key (SPKI or RSA)',
    );
  }
  return pem;
}
