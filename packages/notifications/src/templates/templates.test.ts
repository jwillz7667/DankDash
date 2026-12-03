/**
 * Snapshot + structural tests for every entry in the template registry.
 *
 * Two layers:
 *   1. Structural — for each template, assert the set of channels it
 *      renders into and the data keys that downstream iOS apps depend on
 *      (templateKey, orderId, etc.). Catches accidental channel removal
 *      and userInfo-key renames in code review.
 *   2. Inline snapshot — pin the full rendered output for one
 *      representative payload per template. Wording changes ripple here
 *      so they get explicit review instead of slipping through silently.
 *
 * Order-related templates use a canonical UUIDv7 prefix so the
 * `formatOrderShort('#01935F3D')` projection is deterministic across runs.
 */
import { MN_MINIMUM_AGE_YEARS, MN_PER_TRANSACTION_LIMITS } from '@dankdash/compliance';
import { describe, expect, it } from 'vitest';
import { renderTemplate, TEMPLATES } from './registry.js';
import type { NotificationTemplateKey } from '../types.js';

const ORDER_ID = '01935f3d-0000-7000-8000-0000000000aa';
// `orders.short_code`; chosen so the rendered `#01935F3D` reference stays readable.
const SHORT_CODE = '01935F3D';
const DISPENSARY_ID = '01935f3d-0000-7000-8000-000000000010';
const OFFER_ID = '01935f3d-0000-7000-8000-000000000020';
const PAYOUT_ID = '01935f3d-0000-7000-8000-000000000030';

describe('TEMPLATES registry', () => {
  it('has at least 15 entries per spec §5.1', () => {
    const keys = Object.keys(TEMPLATES) as NotificationTemplateKey[];
    expect(keys.length).toBeGreaterThanOrEqual(15);
  });

  it('produces at least one rendered channel for every key', () => {
    const samples: Readonly<Record<NotificationTemplateKey, () => unknown>> = {
      'order.accepted': () =>
        renderTemplate('order.accepted', {
          orderId: ORDER_ID,
          shortCode: SHORT_CODE,
          dispensaryName: 'Green Roots',
        }),
      'order.prepping': () =>
        renderTemplate('order.prepping', {
          orderId: ORDER_ID,
          shortCode: SHORT_CODE,
          dispensaryName: 'Green Roots',
        }),
      'order.ready': () =>
        renderTemplate('order.ready', {
          orderId: ORDER_ID,
          shortCode: SHORT_CODE,
          dispensaryName: 'Green Roots',
        }),
      'order.driver_assigned': () =>
        renderTemplate('order.driver_assigned', {
          orderId: ORDER_ID,
          shortCode: SHORT_CODE,
          driverFirstName: 'Alex',
        }),
      'order.picked_up': () =>
        renderTemplate('order.picked_up', {
          orderId: ORDER_ID,
          shortCode: SHORT_CODE,
          driverFirstName: 'Alex',
        }),
      'order.arriving': () =>
        renderTemplate('order.arriving', {
          orderId: ORDER_ID,
          shortCode: SHORT_CODE,
          driverFirstName: 'Alex',
          etaMinutes: 5,
        }),
      'order.arrived': () =>
        renderTemplate('order.arrived', {
          orderId: ORDER_ID,
          shortCode: SHORT_CODE,
          driverFirstName: 'Alex',
        }),
      'order.completed': () =>
        renderTemplate('order.completed', {
          orderId: ORDER_ID,
          shortCode: SHORT_CODE,
          totalCents: 6_499,
        }),
      'order.canceled': () =>
        renderTemplate('order.canceled', {
          orderId: ORDER_ID,
          shortCode: SHORT_CODE,
          reason: 'The dispensary is closed.',
        }),
      'order.rejected': () =>
        renderTemplate('order.rejected', {
          orderId: ORDER_ID,
          shortCode: SHORT_CODE,
          dispensaryName: 'Green Roots',
          reason: 'An item is out of stock.',
        }),
      'payment.failed': () =>
        renderTemplate('payment.failed', {
          orderId: ORDER_ID,
          shortCode: SHORT_CODE,
          amountCents: 6_499,
          reason: 'card declined',
        }),
      'refund.issued': () =>
        renderTemplate('refund.issued', {
          orderId: ORDER_ID,
          shortCode: SHORT_CODE,
          amountCents: 1_999,
          reason: 'item out of stock',
        }),
      'dispensary.new_nearby': () =>
        renderTemplate('dispensary.new_nearby', {
          dispensaryId: DISPENSARY_ID,
          dispensaryName: 'Pine Belt Cannabis',
          distanceMiles: 2.4,
        }),
      'dispatch.offer': () =>
        renderTemplate('dispatch.offer', {
          offerId: OFFER_ID,
          orderId: ORDER_ID,
          shortCode: SHORT_CODE,
          dispensaryName: 'Green Roots',
          distanceMiles: 3.1,
          expiresInSeconds: 30,
        }),
      'dispatch.offer_expired': () =>
        renderTemplate('dispatch.offer_expired', {
          offerId: OFFER_ID,
          orderId: ORDER_ID,
          shortCode: SHORT_CODE,
        }),
      'dispatch.canceled': () =>
        renderTemplate('dispatch.canceled', {
          orderId: ORDER_ID,
          shortCode: SHORT_CODE,
          reason: 'customer canceled',
        }),
      'vendor.new_order': () =>
        renderTemplate('vendor.new_order', {
          orderId: ORDER_ID,
          shortCode: 'AB123',
          dispensaryName: 'Green Roots',
          totalCents: 6_250,
        }),
      'vendor.payout.completed': () =>
        renderTemplate('vendor.payout.completed', {
          payoutId: PAYOUT_ID,
          amountCents: 250_000,
          periodEnd: '2026-05-18',
        }),
      'vendor.metrc.reconciliation_discrepancy': () =>
        renderTemplate('vendor.metrc.reconciliation_discrepancy', {
          dispensaryName: 'Green Roots',
          discrepancyCount: 3,
          kinds: ['quantity_mismatch', 'unrecorded_sale'],
        }),
      'vendor.metrc.report_failed': () =>
        renderTemplate('vendor.metrc.report_failed', {
          dispensaryName: 'Green Roots',
          shortCode: SHORT_CODE,
          reason: '[422] Metrc returned status 422',
        }),
      'vendor.metrc.report_failed_digest': () =>
        renderTemplate('vendor.metrc.report_failed_digest', {
          dispensaryName: 'Green Roots',
          failedCount: 2,
          orders: [
            { shortCode: SHORT_CODE, reason: '[422] bad tag' },
            { shortCode: 'XYZ999', reason: 'timeout' },
          ],
        }),
      'dispute.opened': () =>
        renderTemplate('dispute.opened', {
          orderId: ORDER_ID,
          shortCode: 'ABC123',
          dispensaryName: 'Green Roots',
          categoryLabel: 'Missing item',
        }),
      'dispute.resolved': () =>
        renderTemplate('dispute.resolved', {
          orderId: ORDER_ID,
          shortCode: SHORT_CODE,
          resolution: 'refund',
          refundAmountCents: 1_999,
        }),
      'auth.welcome': () => renderTemplate('auth.welcome', { firstName: 'Sam' }),
      'auth.id_verification_required': () =>
        renderTemplate('auth.id_verification_required', { reason: 'document expired' }),
      'auth.password_reset': () =>
        renderTemplate('auth.password_reset', { code: 'ABCDE-FGHJK', expiresInMinutes: 15 }),
    };
    for (const [key, run] of Object.entries(samples)) {
      const rendered = run() as ReadonlyArray<unknown>;
      expect(rendered.length, `template ${key} returned no channels`).toBeGreaterThan(0);
    }
  });
});

describe('order lifecycle templates', () => {
  it('order.accepted renders push + in_app and omits the ETA when not provided', () => {
    const rendered = renderTemplate('order.accepted', {
      orderId: ORDER_ID,
      shortCode: SHORT_CODE,
      dispensaryName: 'Green Roots',
    });
    expect(rendered.map((r) => r.channel)).toEqual(['push', 'in_app']);
    const push = rendered[0];
    if (push?.channel !== 'push') throw new TypeError('expected push');
    expect(push.title).toBe('Order accepted');
    expect(push.body).toBe('Green Roots accepted your order #01935F3D.');
    expect(push.collapseId).toBe(`order-${ORDER_ID}`);
    expect(push.data['orderId']).toBe(ORDER_ID);
  });

  it('order.accepted includes the ETA suffix when etaMinutes is provided', () => {
    const rendered = renderTemplate('order.accepted', {
      orderId: ORDER_ID,
      shortCode: SHORT_CODE,
      dispensaryName: 'Green Roots',
      etaMinutes: 12,
    });
    const push = rendered[0];
    if (push?.channel !== 'push') throw new TypeError('expected push');
    expect(push.body).toContain('Estimated ready in 12 minutes');
  });

  it('order.accepted confirms the scheduled window when scheduledForIso is provided', () => {
    // 2026-07-02T20:00:00Z = 3:00 PM CDT (America/Chicago).
    const rendered = renderTemplate('order.accepted', {
      orderId: ORDER_ID,
      shortCode: SHORT_CODE,
      dispensaryName: 'Green Roots',
      scheduledForIso: '2026-07-02T20:00:00.000Z',
    });
    const push = rendered[0];
    if (push?.channel !== 'push') throw new TypeError('expected push');
    expect(push.body).toContain('Scheduled for delivery');
    expect(push.body).toContain('Thu, Jul 2 at 3:00 PM');
  });

  it('order.accepted prefers the scheduled window over an ETA when both are present', () => {
    const rendered = renderTemplate('order.accepted', {
      orderId: ORDER_ID,
      shortCode: SHORT_CODE,
      dispensaryName: 'Green Roots',
      etaMinutes: 12,
      scheduledForIso: '2026-07-02T20:00:00.000Z',
    });
    const push = rendered[0];
    if (push?.channel !== 'push') throw new TypeError('expected push');
    expect(push.body).toContain('Scheduled for delivery');
    expect(push.body).not.toContain('Estimated ready');
  });

  it('order.prepping renders push + in_app with the dispensary name', () => {
    const rendered = renderTemplate('order.prepping', {
      orderId: ORDER_ID,
      shortCode: SHORT_CODE,
      dispensaryName: 'Green Roots',
    });
    expect(rendered.map((r) => r.channel)).toEqual(['push', 'in_app']);
    const push = rendered[0];
    if (push?.channel !== 'push') throw new TypeError('expected push');
    expect(push.body).toContain('Green Roots is preparing');
  });

  it('order.ready renders push + in_app waiting-for-driver copy', () => {
    const rendered = renderTemplate('order.ready', {
      orderId: ORDER_ID,
      shortCode: SHORT_CODE,
      dispensaryName: 'Green Roots',
    });
    expect(rendered.map((r) => r.channel)).toEqual(['push', 'in_app']);
    const push = rendered[0];
    if (push?.channel !== 'push') throw new TypeError('expected push');
    expect(push.body).toContain('waiting for a driver');
  });

  it('order.driver_assigned renders push + in_app with the driver first name', () => {
    const rendered = renderTemplate('order.driver_assigned', {
      orderId: ORDER_ID,
      shortCode: SHORT_CODE,
      driverFirstName: 'Alex',
    });
    expect(rendered.map((r) => r.channel)).toEqual(['push', 'in_app']);
    const push = rendered[0];
    if (push?.channel !== 'push') throw new TypeError('expected push');
    expect(push.title).toBe('Driver assigned');
    expect(push.body).toContain('Alex is on the way to pick up');
    expect(push.data['orderId']).toBe(ORDER_ID);
    expect(push.data['driverFirstName']).toBe('Alex');
  });

  it('order.picked_up renders push + sms (no in_app) with the driver first name', () => {
    const rendered = renderTemplate('order.picked_up', {
      orderId: ORDER_ID,
      shortCode: SHORT_CODE,
      driverFirstName: 'Alex',
    });
    expect(rendered.map((r) => r.channel)).toEqual(['push', 'sms']);
    const sms = rendered[1];
    if (sms?.channel !== 'sms') throw new TypeError('expected sms');
    expect(sms.body).toContain('Alex picked up');
    expect(sms.body).toContain('Reply STOP to opt out');
  });

  it('order.arriving renders push + sms with the ETA in minutes', () => {
    const rendered = renderTemplate('order.arriving', {
      orderId: ORDER_ID,
      shortCode: SHORT_CODE,
      driverFirstName: 'Alex',
      etaMinutes: 5,
    });
    const push = rendered[0];
    if (push?.channel !== 'push') throw new TypeError('expected push');
    expect(push.data['etaMinutes']).toBe('5');
    expect(push.collapseId).toBe(`order-${ORDER_ID}`);
    const sms = rendered[1];
    if (sms?.channel !== 'sms') throw new TypeError('expected sms');
    expect(sms.body).toContain('5 minutes away');
  });

  it('order.arrived renders push + sms with "Have your ID ready"', () => {
    const rendered = renderTemplate('order.arrived', {
      orderId: ORDER_ID,
      shortCode: SHORT_CODE,
      driverFirstName: 'Alex',
    });
    const push = rendered[0];
    if (push?.channel !== 'push') throw new TypeError('expected push');
    expect(push.body).toContain('Have your ID ready');
    const sms = rendered[1];
    if (sms?.channel !== 'sms') throw new TypeError('expected sms');
    expect(sms.body).toContain('Please have your ID ready');
  });

  it('order.completed renders push + in_app + email with the order total', () => {
    const rendered = renderTemplate('order.completed', {
      orderId: ORDER_ID,
      shortCode: SHORT_CODE,
      totalCents: 6_499,
    });
    expect(rendered.map((r) => r.channel)).toEqual(['push', 'in_app', 'email']);
    const email = rendered[2];
    if (email?.channel !== 'email') throw new TypeError('expected email');
    expect(email.subject).toContain('#01935F3D');
    expect(email.text).toContain('$64.99');
  });

  it('order.canceled renders push + in_app with the cancellation reason', () => {
    const rendered = renderTemplate('order.canceled', {
      orderId: ORDER_ID,
      shortCode: SHORT_CODE,
      reason: 'The dispensary is closed.',
    });
    expect(rendered.map((r) => r.channel)).toEqual(['push', 'in_app']);
    const push = rendered[0];
    if (push?.channel !== 'push') throw new TypeError('expected push');
    expect(push.title).toBe('Order canceled');
    expect(push.body).toContain('The dispensary is closed.');
    expect(push.body).toContain('#01935F3D');
  });

  it('order.rejected renders push + in_app + email with the dispensary name and reason', () => {
    const rendered = renderTemplate('order.rejected', {
      orderId: ORDER_ID,
      shortCode: SHORT_CODE,
      dispensaryName: 'Green Roots',
      reason: 'An item is out of stock.',
    });
    expect(rendered.map((r) => r.channel)).toEqual(['push', 'in_app', 'email']);
    const push = rendered[0];
    if (push?.channel !== 'push') throw new TypeError('expected push');
    expect(push.body).toContain('Green Roots');
    expect(push.body).toContain('An item is out of stock.');
    const email = rendered[2];
    if (email?.channel !== 'email') throw new TypeError('expected email');
    expect(email.subject).toContain('#01935F3D');
    expect(email.text).toContain('An item is out of stock.');
  });

  it('payment.failed renders push + email with the amount and reason', () => {
    const rendered = renderTemplate('payment.failed', {
      orderId: ORDER_ID,
      shortCode: SHORT_CODE,
      amountCents: 6_499,
      reason: 'Card declined.',
    });
    expect(rendered.map((r) => r.channel)).toEqual(['push', 'email']);
    const email = rendered[1];
    if (email?.channel !== 'email') throw new TypeError('expected email');
    expect(email.text).toContain('Card declined.');
    expect(email.text).toContain('$64.99');
  });

  it('refund.issued renders push + email with the refund amount and reason', () => {
    const rendered = renderTemplate('refund.issued', {
      orderId: ORDER_ID,
      shortCode: SHORT_CODE,
      amountCents: 1_999,
      reason: 'Item out of stock.',
    });
    expect(rendered.map((r) => r.channel)).toEqual(['push', 'email']);
    const email = rendered[1];
    if (email?.channel !== 'email') throw new TypeError('expected email');
    expect(email.text).toContain('Item out of stock.');
    expect(email.text).toContain('$19.99');
  });
});

describe('dispensary template', () => {
  it('dispensary.new_nearby renders push + in_app with the distance', () => {
    const rendered = renderTemplate('dispensary.new_nearby', {
      dispensaryId: DISPENSARY_ID,
      dispensaryName: 'Pine Belt Cannabis',
      distanceMiles: 2.4,
    });
    expect(rendered.map((r) => r.channel)).toEqual(['push', 'in_app']);
    const push = rendered[0];
    if (push?.channel !== 'push') throw new TypeError('expected push');
    expect(push.body).toContain('2.4 mi away');
    expect(push.data['dispensaryId']).toBe(DISPENSARY_ID);
  });
});

describe('dispatch templates', () => {
  it('dispatch.offer renders push-only with the distance, dispensary, and expiry', () => {
    const rendered = renderTemplate('dispatch.offer', {
      offerId: OFFER_ID,
      orderId: ORDER_ID,
      shortCode: SHORT_CODE,
      dispensaryName: 'Green Roots',
      distanceMiles: 3.1,
      expiresInSeconds: 30,
    });
    expect(rendered.map((r) => r.channel)).toEqual(['push']);
    const push = rendered[0];
    if (push?.channel !== 'push') throw new TypeError('expected push');
    expect(push.body).toBe('Green Roots • 3.1 mi • respond in 1 minute');
    expect(push.collapseId).toBe(`offer-${ORDER_ID}`);
    expect(push.contentAvailable).toBe(false);
    expect(push.data['offerId']).toBe(OFFER_ID);
  });

  it('dispatch.offer carries exactly the DankDasher routing contract keys', () => {
    const rendered = renderTemplate('dispatch.offer', {
      offerId: OFFER_ID,
      orderId: ORDER_ID,
      shortCode: SHORT_CODE,
      dispensaryName: 'Green Roots',
      distanceMiles: 3.1,
      expiresInSeconds: 30,
    });
    const push = rendered[0];
    if (push?.channel !== 'push') throw new TypeError('expected push');
    // DriverPushRouter reads `deepLink` first, then `type` + `orderId`.
    expect(push.data).toEqual({
      templateKey: 'dispatch.offer',
      type: 'dispatch.offer',
      offerId: OFFER_ID,
      orderId: ORDER_ID,
      deepLink: `dankdasher://offer/${ORDER_ID}`,
    });
  });

  it('dispatch.offer_expired renders a silent (contentAvailable=true) push', () => {
    const rendered = renderTemplate('dispatch.offer_expired', {
      offerId: OFFER_ID,
      orderId: ORDER_ID,
      shortCode: SHORT_CODE,
    });
    const push = rendered[0];
    if (push?.channel !== 'push') throw new TypeError('expected push');
    expect(push.contentAvailable).toBe(true);
    expect(push.body).toContain('#01935F3D');
  });

  it('dispatch.canceled renders push with the cancellation reason', () => {
    const rendered = renderTemplate('dispatch.canceled', {
      orderId: ORDER_ID,
      shortCode: SHORT_CODE,
      reason: 'customer canceled',
    });
    const push = rendered[0];
    if (push?.channel !== 'push') throw new TypeError('expected push');
    expect(push.body).toContain('customer canceled');
  });
});

describe('vendor templates', () => {
  it('vendor.new_order renders email + in_app with the short code and total', () => {
    const rendered = renderTemplate('vendor.new_order', {
      orderId: ORDER_ID,
      shortCode: 'AB123',
      dispensaryName: 'Green Roots',
      totalCents: 6_250,
    });
    expect(rendered.map((r) => r.channel)).toEqual(['email', 'in_app']);
    const email = rendered[0];
    if (email?.channel !== 'email') throw new TypeError('expected email');
    expect(email.subject).toContain('AB123');
    expect(email.subject).toContain('$62.50');
    expect(email.text).toContain('Green Roots');
    const inApp = rendered[1];
    if (inApp?.channel !== 'in_app') throw new TypeError('expected in_app');
    expect(inApp.data['orderId']).toBe(ORDER_ID);
    expect(inApp.data['shortCode']).toBe('AB123');
  });

  it('vendor.payout.completed renders email-only with the amount and period', () => {
    const rendered = renderTemplate('vendor.payout.completed', {
      payoutId: PAYOUT_ID,
      amountCents: 250_000,
      periodEnd: '2026-05-18',
    });
    expect(rendered.map((r) => r.channel)).toEqual(['email']);
    const email = rendered[0];
    if (email?.channel !== 'email') throw new TypeError('expected email');
    expect(email.subject).toContain('$2,500.00');
    expect(email.text).toContain('2026-05-18');
    expect(email.text).toContain(PAYOUT_ID);
  });

  it('vendor.metrc.reconciliation_discrepancy renders email with comma-joined kinds', () => {
    const rendered = renderTemplate('vendor.metrc.reconciliation_discrepancy', {
      dispensaryName: 'Green Roots',
      discrepancyCount: 3,
      kinds: ['quantity_mismatch', 'unrecorded_sale'],
    });
    const email = rendered[0];
    if (email?.channel !== 'email') throw new TypeError('expected email');
    expect(email.text).toContain('3 discrepancy');
    expect(email.text).toContain('quantity_mismatch, unrecorded_sale');
  });

  it('vendor.metrc.reconciliation_discrepancy falls back to "unknown" when kinds is empty', () => {
    const rendered = renderTemplate('vendor.metrc.reconciliation_discrepancy', {
      dispensaryName: 'Green Roots',
      discrepancyCount: 1,
      kinds: [],
    });
    const email = rendered[0];
    if (email?.channel !== 'email') throw new TypeError('expected email');
    expect(email.text).toContain('Discrepancy kinds: unknown');
  });
});

describe('dispute templates', () => {
  it('dispute.opened renders email + in_app for the vendor with the category', () => {
    const rendered = renderTemplate('dispute.opened', {
      orderId: ORDER_ID,
      shortCode: 'ABC123',
      dispensaryName: 'Green Roots',
      categoryLabel: 'Missing item',
    });
    expect(rendered.map((r) => r.channel)).toEqual(['email', 'in_app']);
    const email = rendered[0];
    if (email?.channel !== 'email') throw new TypeError('expected email');
    expect(email.subject).toContain('ABC123');
    expect(email.text).toContain('Missing item');
    const inApp = rendered[1];
    if (inApp?.channel !== 'in_app') throw new TypeError('expected in_app');
    expect(inApp.data.templateKey).toBe('dispute.opened');
    expect(inApp.data.shortCode).toBe('ABC123');
  });

  it('dispute.resolved (refund) renders push + in_app and states the refund amount', () => {
    const rendered = renderTemplate('dispute.resolved', {
      orderId: ORDER_ID,
      shortCode: SHORT_CODE,
      resolution: 'refund',
      refundAmountCents: 1_999,
    });
    expect(rendered.map((r) => r.channel)).toEqual(['push', 'in_app']);
    const push = rendered[0];
    if (push?.channel !== 'push') throw new TypeError('expected push');
    expect(push.body).toContain('$19.99');
    expect(push.data.resolution).toBe('refund');
  });

  it('dispute.resolved (refund without an amount) confirms the resolution without a figure', () => {
    const rendered = renderTemplate('dispute.resolved', {
      orderId: ORDER_ID,
      shortCode: SHORT_CODE,
      resolution: 'refund',
    });
    const push = rendered[0];
    if (push?.channel !== 'push') throw new TypeError('expected push');
    expect(push.body).toContain('We resolved your reported issue');
    expect(push.body).not.toContain('$');
  });

  it('dispute.resolved (no_action) omits any refund language', () => {
    const rendered = renderTemplate('dispute.resolved', {
      orderId: ORDER_ID,
      shortCode: SHORT_CODE,
      resolution: 'no_action',
    });
    const push = rendered[0];
    if (push?.channel !== 'push') throw new TypeError('expected push');
    expect(push.body).not.toContain('refund');
    expect(push.body).toContain('No further action');
  });
});

describe('auth templates', () => {
  it('auth.welcome renders email + in_app and embeds the first name', () => {
    const rendered = renderTemplate('auth.welcome', { firstName: 'Sam' });
    expect(rendered.map((r) => r.channel)).toEqual(['email', 'in_app']);
    const email = rendered[0];
    if (email?.channel !== 'email') throw new TypeError('expected email');
    expect(email.text).toContain('Hi Sam,');
    const inApp = rendered[1];
    if (inApp?.channel !== 'in_app') throw new TypeError('expected in_app');
    expect(inApp.body).toContain('Hi Sam!');
  });

  it('auth.welcome states the statutory caps from the compliance constants (L-24)', () => {
    const rendered = renderTemplate('auth.welcome', { firstName: 'Sam' });
    const email = rendered[0];
    if (email?.channel !== 'email') throw new TypeError('expected email');
    const { flowerGramsMax, concentrateGramsMax, edibleThcMgMax } = MN_PER_TRANSACTION_LIMITS;
    expect(email.text).toContain(
      `${flowerGramsMax.toString()}g flower / ${concentrateGramsMax.toString()}g concentrate / ${edibleThcMgMax.toString()}mg total edible THC`,
    );
    expect(email.text).toContain(`You must be ${MN_MINIMUM_AGE_YEARS.toString()}+`);
  });

  it('auth.id_verification_required renders push + email with the reason', () => {
    const rendered = renderTemplate('auth.id_verification_required', {
      reason: 'document expired',
    });
    expect(rendered.map((r) => r.channel)).toEqual(['push', 'email']);
    const push = rendered[0];
    if (push?.channel !== 'push') throw new TypeError('expected push');
    expect(push.body).toContain('document expired');
    const email = rendered[1];
    if (email?.channel !== 'email') throw new TypeError('expected email');
    expect(email.text).toContain('document expired');
  });

  it('auth.password_reset renders email-only with the code and expiry, never push/sms', () => {
    const rendered = renderTemplate('auth.password_reset', {
      code: 'ABCDE-FGHJK',
      expiresInMinutes: 15,
    });
    // Email only: a reset code must not fan out to a lock-screen push or SMS.
    expect(rendered.map((r) => r.channel)).toEqual(['email']);
    const email = rendered[0];
    if (email?.channel !== 'email') throw new TypeError('expected email');
    expect(email.subject).toBe('Your DankDash password reset code');
    expect(email.text).toContain('ABCDE-FGHJK');
    expect(email.text).toContain('15 minutes');
    expect(email.text).toContain("If you didn't ask to reset");
  });
});

describe('inline snapshots — wording stability', () => {
  // One canonical snapshot per template family. Wording changes ripple
  // here so they get explicit review.
  it('order.accepted (with eta) renders to a stable shape', () => {
    expect(
      renderTemplate('order.accepted', {
        orderId: ORDER_ID,
        shortCode: SHORT_CODE,
        dispensaryName: 'Green Roots',
        etaMinutes: 12,
      }),
    ).toMatchInlineSnapshot(`
      [
        {
          "body": "Green Roots accepted your order #01935F3D. Estimated ready in 12 minutes.",
          "channel": "push",
          "collapseId": "order-01935f3d-0000-7000-8000-0000000000aa",
          "contentAvailable": false,
          "data": {
            "orderId": "01935f3d-0000-7000-8000-0000000000aa",
            "templateKey": "order.accepted",
          },
          "title": "Order accepted",
        },
        {
          "body": "Green Roots accepted your order #01935F3D. Estimated ready in 12 minutes.",
          "channel": "in_app",
          "data": {
            "orderId": "01935f3d-0000-7000-8000-0000000000aa",
            "templateKey": "order.accepted",
          },
          "title": "Order accepted",
        },
      ]
    `);
  });

  it('order.completed renders to a stable shape', () => {
    expect(
      renderTemplate('order.completed', {
        orderId: ORDER_ID,
        shortCode: SHORT_CODE,
        totalCents: 6_499,
      }),
    ).toMatchInlineSnapshot(`
      [
        {
          "body": "Order #01935F3D for $64.99 delivered. Thanks for ordering with DankDash!",
          "channel": "push",
          "collapseId": "order-01935f3d-0000-7000-8000-0000000000aa",
          "contentAvailable": false,
          "data": {
            "orderId": "01935f3d-0000-7000-8000-0000000000aa",
            "templateKey": "order.completed",
          },
          "title": "Delivered",
        },
        {
          "body": "Order #01935F3D for $64.99 delivered. Thanks for ordering with DankDash!",
          "channel": "in_app",
          "data": {
            "orderId": "01935f3d-0000-7000-8000-0000000000aa",
            "templateKey": "order.completed",
          },
          "title": "Delivered",
        },
        {
          "channel": "email",
          "subject": "Your DankDash order #01935F3D was delivered",
          "text": "Thanks for your order!

      Your order #01935F3D totaling $64.99 was delivered successfully.

      Your receipt is attached to your account; tap the Orders tab in the app for full details.

      — The DankDash team",
        },
      ]
    `);
  });

  it('dispatch.offer renders to a stable shape', () => {
    expect(
      renderTemplate('dispatch.offer', {
        offerId: OFFER_ID,
        orderId: ORDER_ID,
        shortCode: SHORT_CODE,
        dispensaryName: 'Green Roots',
        distanceMiles: 3.1,
        expiresInSeconds: 30,
      }),
    ).toMatchInlineSnapshot(`
      [
        {
          "body": "Green Roots • 3.1 mi • respond in 1 minute",
          "channel": "push",
          "collapseId": "offer-01935f3d-0000-7000-8000-0000000000aa",
          "contentAvailable": false,
          "data": {
            "deepLink": "dankdasher://offer/01935f3d-0000-7000-8000-0000000000aa",
            "offerId": "01935f3d-0000-7000-8000-000000000020",
            "orderId": "01935f3d-0000-7000-8000-0000000000aa",
            "templateKey": "dispatch.offer",
            "type": "dispatch.offer",
          },
          "title": "New delivery offer",
        },
      ]
    `);
  });
});

describe('vendor.metrc.report_failed', () => {
  it('emails the order reference and the last error', () => {
    const [email] = renderTemplate('vendor.metrc.report_failed', {
      dispensaryName: 'Green Roots',
      shortCode: SHORT_CODE,
      reason: '[422] bad tag',
    });
    if (email?.channel !== 'email') throw new TypeError('expected email');
    expect(email.subject).toContain('#01935F3D');
    expect(email.text).toContain('[422] bad tag');
    expect(email.text).toContain('Green Roots');
  });
});

describe('vendor.metrc.report_failed_digest (audit H-9)', () => {
  it('lists up to 20 orders and summarises the rest as a count', () => {
    const orders = Array.from({ length: 25 }, (_, i) => ({
      shortCode: `S${String(i).padStart(4, '0')}`,
      reason: `reason-${String(i)}`,
    }));
    const [email] = renderTemplate('vendor.metrc.report_failed_digest', {
      dispensaryName: 'Green Roots',
      failedCount: 30,
      orders,
    });
    if (email?.channel !== 'email') throw new TypeError('expected email');
    expect(email.subject).toContain('30 Metrc receipts');
    expect(email.text).toContain('reason-19');
    expect(email.text).not.toContain('reason-20');
    expect(email.text).toContain('and 10 more');
  });
});

describe('SMS free-text sanitization (audit L-18)', () => {
  it('strips links and odd characters from the driver name in every SMS', () => {
    const name = 'Bob visit evil.example/win http://x.y <b>now</b>';
    for (const key of ['order.picked_up', 'order.arrived'] as const) {
      const sms = renderTemplate(key, {
        orderId: ORDER_ID,
        shortCode: SHORT_CODE,
        driverFirstName: name,
      }).find((n) => n.channel === 'sms');
      if (sms?.channel !== 'sms') throw new TypeError('expected sms');
      expect(sms.body).not.toMatch(/example|http|<|>/);
      expect(sms.body).toMatch(/^DankDash: Bob visit/);
    }
  });
});
