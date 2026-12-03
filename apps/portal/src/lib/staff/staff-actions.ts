/**
 * Contract the staff page uses to talk to the vendor-staff surface.
 * Factored out as an interface so:
 *
 *   - Production wires the Next.js server actions in {@link import('./actions.js')}
 *     (which call `ApiClient` server-side, never leaking the access token).
 *   - Tests inject in-memory fakes — no Auth.js session, no Next runtime.
 *
 * Mirrors the `VendorListingActions` pattern from Phase 15.1.
 */
import type {
  InviteStaffInput,
  InviteStaffResult,
  PatchStaffInput,
  VendorStaffMember,
} from '../api/vendor-staff.js';

export interface VendorStaffActions {
  /** Replace the table snapshot. Called after every mutation. */
  readonly list: () => Promise<readonly VendorStaffMember[]>;
  /** Invite by email. The API answers 202 without the row; re-list afterwards. */
  readonly invite: (input: InviteStaffInput) => Promise<InviteStaffResult>;
  /** Change a staff member's role. Returns the patched row. */
  readonly patchRole: (staffId: string, input: PatchStaffInput) => Promise<VendorStaffMember>;
  /** Soft-remove (revokes access). Idempotent on already-removed rows. */
  readonly remove: (staffId: string) => Promise<void>;
}
