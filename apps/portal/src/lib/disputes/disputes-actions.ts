/**
 * Contract the Disputes board uses to resolve a dispute. Factored as an
 * interface so production wires the Next server action while component tests
 * inject an in-memory fake (no Auth.js, no Next runtime) — same pattern as
 * `VendorOrderActions` / `PayoutBankActions`.
 */
import type { ResolveDisputeInput, VendorDispute } from '../api/vendor-disputes.js';

export interface DisputeActions {
  readonly resolve: (orderId: string, input: ResolveDisputeInput) => Promise<VendorDispute>;
}
