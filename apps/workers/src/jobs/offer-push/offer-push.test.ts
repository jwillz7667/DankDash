import { type Logger } from '@dankdash/config';
import {
  type DispensariesRepository,
  type DriversRepository,
  type OrdersRepository,
} from '@dankdash/db';
import { type DispatchOutcome } from '@dankdash/notifications';
import { type PublishRealtimeEventInput } from '@dankdash/realtime-events';
import { describe, expect, it, vi } from 'vitest';
import { pushOfferToDriver, withOfferPush, type OfferPushDeps } from './offer-push.js';

const OFFER = {
  offerId: '00000000-0000-7000-8000-000000000001',
  orderId: '00000000-0000-7000-8000-000000000002',
  driverId: '00000000-0000-7000-8000-000000000003',
  expiresAt: '2026-05-19T12:00:45.000Z',
  payoutEstimateCents: 900,
  distanceMiles: 2.4,
};
const NOW = new Date('2026-05-19T12:00:00.000Z');

function deps(overrides: Partial<Record<'driver' | 'order' | 'dispensary', unknown>> = {}): {
  deps: OfferPushDeps;
  dispatch: ReturnType<typeof vi.fn>;
  warn: ReturnType<typeof vi.fn>;
} {
  const dispatch = vi.fn(() => Promise.resolve<DispatchOutcome>({ skipped: false, results: [] }));
  const warn = vi.fn();
  const value = (key: 'driver' | 'order' | 'dispensary', fallback: unknown): unknown =>
    key in overrides ? overrides[key] : fallback;
  return {
    dispatch,
    warn,
    deps: {
      dispatcher: { dispatch },
      drivers: {
        findById: () => Promise.resolve(value('driver', { userId: 'driver-user' })),
      } as unknown as DriversRepository,
      orders: {
        findById: () =>
          Promise.resolve(value('order', { shortCode: 'DD9', dispensaryId: 'disp-1' })),
      } as unknown as OrdersRepository,
      dispensaries: {
        findById: () =>
          Promise.resolve(value('dispensary', { dba: 'North Loop', legalName: 'NL LLC' })),
      } as unknown as DispensariesRepository,
      logger: { warn } as unknown as Logger,
      clock: () => NOW,
    },
  };
}

describe('pushOfferToDriver', () => {
  it('sends dispatch.offer to the driver user on the driver app, keyed by offer', async () => {
    const { deps: d, dispatch } = deps();
    await pushOfferToDriver(d, OFFER);
    expect(dispatch).toHaveBeenCalledWith({
      userId: 'driver-user',
      templateKey: 'dispatch.offer',
      payload: {
        offerId: OFFER.offerId,
        orderId: OFFER.orderId,
        shortCode: 'DD9',
        dispensaryName: 'North Loop',
        distanceMiles: 2.4,
        expiresInSeconds: 45,
      },
      appVariant: 'driver',
      idempotencyKey: OFFER.offerId,
    });
  });

  it('skips when the driver or order is gone, and falls back on a missing dispensary', async () => {
    const missing = deps({ driver: null });
    await pushOfferToDriver(missing.deps, OFFER);
    expect(missing.dispatch).not.toHaveBeenCalled();
    expect(missing.warn).toHaveBeenCalled();

    const noDispensary = deps({ dispensary: null });
    await pushOfferToDriver(noDispensary.deps, { ...OFFER, expiresAt: '2026-05-19T11:00:00.000Z' });
    expect(noDispensary.dispatch.mock.calls[0]?.[0]).toMatchObject({
      payload: { dispensaryName: 'A dispensary', expiresInSeconds: 0 },
    });
  });

  it('never throws when the dispatcher fails', async () => {
    const failing = deps();
    failing.dispatch.mockRejectedValueOnce(new Error('apns down'));
    await expect(pushOfferToDriver(failing.deps, OFFER)).resolves.toBeUndefined();
    expect(failing.warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'offer_push.failed' }),
      expect.any(String),
    );
  });
});

describe('withOfferPush', () => {
  it('publishes every event and pushes only for offer:new', async () => {
    const { deps: d, dispatch } = deps();
    const publish = vi.fn(() => Promise.resolve('1-0'));
    const tracked: Promise<void>[] = [];
    const wrapped = withOfferPush(publish, d, (p) => tracked.push(p));
    const offerEvent: PublishRealtimeEventInput = {
      id: 'e1',
      emittedAt: NOW.toISOString(),
      source: 'workers',
      event: { type: 'offer:new', payload: OFFER },
    };
    const expired: PublishRealtimeEventInput = {
      id: 'e2',
      emittedAt: NOW.toISOString(),
      source: 'workers',
      event: {
        type: 'offer:expired',
        payload: {
          offerId: OFFER.offerId,
          orderId: OFFER.orderId,
          driverId: OFFER.driverId,
          expiredAt: NOW.toISOString(),
        },
      },
    };
    await expect(wrapped(offerEvent)).resolves.toBe('1-0');
    await wrapped(expired);
    await Promise.all(tracked);
    expect(publish).toHaveBeenCalledTimes(2);
    expect(tracked).toHaveLength(1);
    expect(dispatch).toHaveBeenCalledTimes(1);
    await withOfferPush(publish, d)(offerEvent);
  });
});
