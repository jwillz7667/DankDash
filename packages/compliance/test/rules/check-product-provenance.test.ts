/**
 * Product-provenance rule. Re-runs the product admissibility rules on every
 * cart line and fails closed:
 *   - cannabis-beverage gates (Minn. Stat. § 342.27, subd. (e)): ≤ 10 mg THC
 *     per serving, ≤ 2 servings per container, both present, and
 *     thcMgPerUnit = thcMgPerServing × servingCount;
 *   - capped flower/concentrate lines must weigh > 0 g, capped edible lines
 *     must carry > 0 mg THC (otherwise they count as zero toward the cap);
 *   - no negative weight or THC on any line.
 * The rule walks every cart line so a mixed-bad cart produces violations for
 * every offender.
 */
import { Decimal } from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { checkProductProvenance, evaluateCart, type ProductType } from '../../src/index.js';
import { makeCartLine, makeContext } from '../fixtures.js';

/** A beverage line whose per-unit THC is consistent with its serving math. */
function beverage(perServing: string | null, servings: number | null, perUnit?: string) {
  const unit =
    perUnit ??
    (perServing !== null && servings !== null
      ? new Decimal(perServing).times(servings).toString()
      : '10');
  return makeCartLine({
    productType: 'beverage',
    thcMgPerUnit: new Decimal(unit),
    thcMgPerServing: perServing === null ? null : new Decimal(perServing),
    servingCount: servings,
  });
}

function violationsOf(cart: Parameters<typeof makeContext>[0]): readonly Record<string, unknown>[] {
  const res = checkProductProvenance(makeContext(cart));
  return res.details['violations'] as readonly Record<string, unknown>[];
}

describe('checkProductProvenance — beverages', () => {
  it('passes a beverage with 10 mg/serving and 2 servings (at the caps)', () => {
    const res = checkProductProvenance(makeContext({ cart: [beverage('10', 2)] }));
    expect(res.passed).toBe(true);
  });

  it('fails a beverage with 11 mg/serving', () => {
    const res = checkProductProvenance(makeContext({ cart: [beverage('11', 1)] }));
    expect(res.passed).toBe(false);
    expect(res.details['violations']).toEqual([
      expect.objectContaining({ reason: 'beverage_potency_exceeds_cap', value: 11, cap: 10 }),
    ]);
  });

  it('fails a beverage with 3 servings', () => {
    const res = checkProductProvenance(makeContext({ cart: [beverage('5', 3)] }));
    expect(res.passed).toBe(false);
    expect(res.details['violations']).toEqual([
      expect.objectContaining({ reason: 'beverage_servings_exceeds_cap', value: 3, cap: 2 }),
    ]);
  });

  it('fails (data integrity) when thcMgPerServing is null on a beverage', () => {
    const res = checkProductProvenance(makeContext({ cart: [beverage(null, 1)] }));
    expect(res.passed).toBe(false);
    expect(res.details['violations']).toEqual([
      expect.objectContaining({ reason: 'beverage_thc_per_serving_missing' }),
    ]);
  });

  it('fails (data integrity) when servingCount is null on a beverage', () => {
    const res = checkProductProvenance(makeContext({ cart: [beverage('5', null)] }));
    expect(res.passed).toBe(false);
    expect(res.details['violations']).toEqual([
      expect.objectContaining({ reason: 'beverage_serving_count_missing' }),
    ]);
  });

  it('fails a beverage whose per-unit THC understates serving × count', () => {
    // 10 mg × 2 servings = 20 mg in the can, but the line claims 1 mg. The
    // edible cap sums thcMgPerUnit, so this line would count 1/20th.
    const res = checkProductProvenance(makeContext({ cart: [beverage('10', 2, '1')] }));
    expect(res.passed).toBe(false);
    expect(res.details['violations']).toEqual([
      expect.objectContaining({ reason: 'beverage_unit_thc_mismatch', value: 1, expected: 20 }),
    ]);
  });

  it('fails a beverage with zero per-unit THC (thc_not_positive and mismatch)', () => {
    const reasons = violationsOf({ cart: [beverage('10', 2, '0')] }).map((v) => v['reason']);
    expect(reasons).toEqual(['thc_not_positive', 'beverage_unit_thc_mismatch']);
  });

  it('collects violations from every offending beverage line', () => {
    const violations = violationsOf({
      cart: [beverage('15', 1), beverage('5', 5), beverage(null, null)],
    });
    // 1 over-potency, 1 over-servings, 1 missing potency, 1 missing servings
    expect(violations).toHaveLength(4);
  });

  it('records both potency and servings violations for a single bad line', () => {
    expect(violationsOf({ cart: [beverage('20', 5)] })).toHaveLength(2);
  });
});

describe('checkProductProvenance — capped categories must count toward their cap', () => {
  it.each<ProductType>(['flower', 'preroll', 'infused_preroll', 'vape', 'concentrate'])(
    'fails a %s line with zero weight (would escape the gram cap)',
    (productType) => {
      const line = makeCartLine({
        productType,
        quantity: 9999,
        weightGramsPerUnit: new Decimal('0'),
        thcMgPerUnit: new Decimal('100'),
      });
      const res = checkProductProvenance(makeContext({ cart: [line] }));
      expect(res.passed).toBe(false);
      expect(res.details['violations']).toEqual([
        { lineId: line.id, reason: 'weight_not_positive', value: 0 },
      ]);
    },
  );

  it.each<ProductType>(['edible', 'tincture'])(
    'fails a %s line with zero THC (would escape the mg cap)',
    (productType) => {
      const line = makeCartLine({
        productType,
        quantity: 9999,
        thcMgPerUnit: new Decimal('0'),
      });
      const res = checkProductProvenance(makeContext({ cart: [line] }));
      expect(res.passed).toBe(false);
      expect(res.details['violations']).toEqual([
        { lineId: line.id, reason: 'thc_not_positive', value: 0 },
      ]);
    },
  );

  it('fails a negative flower weight', () => {
    const reasons = violationsOf({
      cart: [makeCartLine({ productType: 'flower', weightGramsPerUnit: new Decimal('-1') })],
    }).map((v) => v['reason']);
    expect(reasons).toEqual(['weight_not_positive']);
  });

  it.each<ProductType>(['topical', 'accessory', 'seed', 'clone'])(
    'passes an exempt %s line with zero weight and zero THC',
    (productType) => {
      const res = checkProductProvenance(makeContext({ cart: [makeCartLine({ productType })] }));
      expect(res.passed).toBe(true);
    },
  );

  it('fails negative weight or THC on an exempt line', () => {
    const reasons = violationsOf({
      cart: [
        makeCartLine({
          productType: 'topical',
          weightGramsPerUnit: new Decimal('-0.5'),
          thcMgPerUnit: new Decimal('-2'),
        }),
      ],
    }).map((v) => v['reason']);
    expect(reasons).toEqual(['weight_negative', 'thc_negative']);
  });

  it('fails negative THC on a gram-capped line', () => {
    const reasons = violationsOf({
      cart: [
        makeCartLine({
          productType: 'flower',
          weightGramsPerUnit: new Decimal('3.5'),
          thcMgPerUnit: new Decimal('-1'),
        }),
      ],
    }).map((v) => v['reason']);
    expect(reasons).toEqual(['thc_negative']);
  });

  it('fails negative weight on an mg-capped line', () => {
    const reasons = violationsOf({
      cart: [
        makeCartLine({
          productType: 'edible',
          weightGramsPerUnit: new Decimal('-1'),
          thcMgPerUnit: new Decimal('100'),
        }),
      ],
    }).map((v) => v['reason']);
    expect(reasons).toEqual(['weight_negative']);
  });

  it('passes well-formed capped lines of every category', () => {
    const cart = [
      makeCartLine({ productType: 'flower', weightGramsPerUnit: new Decimal('3.5') }),
      makeCartLine({ productType: 'vape', weightGramsPerUnit: new Decimal('0.5') }),
      makeCartLine({ productType: 'edible', thcMgPerUnit: new Decimal('100') }),
      makeCartLine({ productType: 'tincture', thcMgPerUnit: new Decimal('300') }),
    ];
    const res = checkProductProvenance(makeContext({ cart }));
    expect(res.passed).toBe(true);
    expect(res.details['violations']).toEqual([]);
  });

  it('makes the whole evaluation fail closed for 9,999 units of 0 g flower', () => {
    // The audit scenario: the per-transaction rule sees 0 g and passes, so the
    // provenance rule is what must stop the sale.
    const evaluation = evaluateCart(
      makeContext({
        cart: [
          makeCartLine({
            productType: 'flower',
            quantity: 9999,
            weightGramsPerUnit: new Decimal('0'),
          }),
        ],
      }),
    );
    const limit = evaluation.rules.find((r) => r.rule === 'per_transaction_limit');
    const provenance = evaluation.rules.find((r) => r.rule === 'product_provenance');
    expect(limit?.passed).toBe(true);
    expect(provenance?.passed).toBe(false);
    expect(evaluation.passed).toBe(false);
  });

  it('passes an empty cart', () => {
    const res = checkProductProvenance(makeContext({ cart: [] }));
    expect(res.passed).toBe(true);
  });
});
