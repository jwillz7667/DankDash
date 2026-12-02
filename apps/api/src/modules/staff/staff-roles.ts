/**
 * Per-dispensary staff roles vs global user roles (M-1, C-6).
 *
 * Vendor authorization uses the per-dispensary `staffRole`; the global role
 * on the JWT only gates portal entry and the MFA requirement. When a user
 * accepts an invite (or an admin attaches an owner) the global role is
 * raised to the staff role if it is a LOWER vendor tier, so portal login and
 * the MFA gate follow the most privileged membership. It is never lowered,
 * and roles outside the vendor ladder (driver, admin, superadmin) are never
 * touched.
 */
import type { StaffRole, UserRole } from '@dankdash/db';

/** Vendor ladder, lowest first. `customer` is the pre-staff starting point. */
const VENDOR_LADDER: readonly UserRole[] = ['customer', 'budtender', 'manager', 'owner'];

/** Global roles that may be raised to `target` (strictly lower on the ladder). */
export function promotableFrom(target: StaffRole): readonly UserRole[] {
  const idx = VENDOR_LADDER.indexOf(target);
  return idx <= 0 ? [] : VENDOR_LADDER.slice(0, idx);
}

/** Staff roles that must present a second factor (contracts doc). */
export const PRIVILEGED_STAFF_ROLES: ReadonlySet<StaffRole> = new Set(['manager', 'owner']);

/** Platform roles that keep their @Roles privileges inside a vendor context. */
export const PLATFORM_ROLES: ReadonlySet<string> = new Set(['admin', 'superadmin']);
