/**
 * Authentication-method references (`amr`, RFC 8176) and the MFA policy
 * for privileged roles (H-15, spec §8: "MFA required for manager, owner,
 * admin, superadmin roles").
 *
 * Every access token carries `amr`: `['pwd']` after a password-only login,
 * `['pwd', 'otp']` after a login that also verified a TOTP code. The session
 * row stores the same list and refresh copies it forward, so a password-only
 * session can never be refreshed into an MFA one.
 */
import { type StaffRole } from '@dankdash/db';
import { PRIVILEGED_STAFF_ROLES } from '../staff/staff-roles.js';

export type AuthMethod = 'pwd' | 'otp';

export const AUTH_METHODS: readonly AuthMethod[] = ['pwd', 'otp'];

export const AMR_PASSWORD: readonly AuthMethod[] = ['pwd'];
export const AMR_PASSWORD_OTP: readonly AuthMethod[] = ['pwd', 'otp'];

/** Global roles that must present a second factor (contracts doc). */
export const PRIVILEGED_ROLES: ReadonlySet<string> = new Set([
  'manager',
  'owner',
  'admin',
  'superadmin',
]);

export function isPrivilegedRole(role: string): boolean {
  return PRIVILEGED_ROLES.has(role);
}

/**
 * Whether any of the memberships is an accepted manager / owner seat. A
 * pending invite does not count: it grants no vendor access until accepted.
 */
export function holdsPrivilegedStaffMembership(
  memberships: readonly { readonly role: StaffRole; readonly acceptedAt: Date | null }[],
): boolean {
  return memberships.some((m) => m.acceptedAt !== null && PRIVILEGED_STAFF_ROLES.has(m.role));
}

export function hasSecondFactor(amr: readonly string[] | undefined): boolean {
  return amr?.includes('otp') === true;
}

/**
 * Narrows an untrusted claim / column value to a known amr list. Anything
 * unrecognised is dropped; an empty result falls back to `['pwd']`, the
 * weakest assumption, so a malformed claim can only ever reduce privilege.
 */
export function parseAmr(value: unknown): readonly AuthMethod[] {
  if (!Array.isArray(value)) return AMR_PASSWORD;
  const out: AuthMethod[] = [];
  for (const v of value as readonly unknown[]) {
    if ((v === 'pwd' || v === 'otp') && !out.includes(v)) out.push(v);
  }
  return out.length === 0 ? AMR_PASSWORD : out;
}
