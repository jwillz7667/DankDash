/**
 * Shape of the principal attached by JwtAuthGuard to the request. Kept in
 * its own file so decorators, guards, and controllers can import it
 * without creating a guard ↔ decorator cycle.
 */
import type { AuthMethod } from '../auth-methods.js';
import type { UserRoleDto } from '../dto/user-summary.dto.js';

export interface AuthenticatedUser {
  readonly userId: string;
  readonly sessionId: string;
  readonly role: UserRoleDto;
  /**
   * Authentication methods from the token's `amr` claim. Always set by
   * JwtAuthGuard; optional only so hand-built principals in unit tests
   * stay valid. Absent is treated as ['pwd'] (no second factor).
   */
  readonly amr?: readonly AuthMethod[];
  /** The access token's `exp` (epoch seconds). Set by JwtAuthGuard. */
  readonly tokenExpiresAt?: number;
}
