/**
 * Product-provenance rule.
 *
 * Re-runs the product admissibility rules from `../product-potency.ts` on
 * every cart line and fails closed on any violation:
 *
 *   - capped flower / concentrate types must carry a positive weight, and
 *     capped edible types a positive THC amount — otherwise the line would
 *     count as zero toward its per-transaction cap (Minn. Stat. § 342.27,
 *     subd. (c)) and an unlimited quantity would pass;
 *   - cannabis beverages (subd. (e)): ≤ 10 mg THC per serving, ≤ 2 servings
 *     per container, both fields present, and `thcMgPerUnit` equal to
 *     `thcMgPerServing × servingCount` (the edible cap sums `thcMgPerUnit`);
 *   - no negative weight or THC on any line.
 *
 * Catalog admission (API product write paths + DB CHECK constraints) is the
 * primary defence; this runtime check is the safety net for data that
 * predates those gates or bypasses them. A line that cannot be counted
 * correctly must not be sold.
 *
 * The rule iterates all cart lines (rather than returning on first failure)
 * so `details.violations` reports every offending line. The iOS client uses
 * the `lineId` to highlight bad rows in place.
 */
import { productPotencyViolations, type ProductPotencyViolation } from '../product-potency.js';
import type { EvaluationContext, RuleResult } from '../types.js';

type Violation = { readonly lineId: string } & ProductPotencyViolation;

export function checkProductProvenance(ctx: EvaluationContext): RuleResult {
  const violations: Violation[] = [];

  for (const line of ctx.cart) {
    for (const violation of productPotencyViolations(line)) {
      violations.push({ lineId: line.id, ...violation });
    }
  }

  return {
    rule: 'product_provenance',
    passed: violations.length === 0,
    details: { violations },
  };
}
