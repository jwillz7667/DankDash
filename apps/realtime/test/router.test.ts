/**
 * Pure-function coverage for the streams router.
 *
 * The end-to-end `streams.test.ts` already drives this routing through a
 * real Redis testcontainer; this file complements it with cheap unit
 * tests that exercise edge cases (no driver assigned, null customer)
 * without spinning containers. Combined, they make a router regression
 * a noisy local failure rather than a CI-only catch.
 */
import { describe, expect, it } from 'vitest';
import { routeEnvelope } from '../src/streams/router.js';
import type { RealtimeEnvelope } from '@dankdash/realtime-events';

const ENV_ID = '01900000-0000-7000-8000-000000000001';
const ORDER_ID = '01900000-0000-7000-8000-00000000000a';
const CUSTOMER_ID = '01900000-0000-7000-8000-00000000000b';
const DRIVER_ID = '01900000-0000-7000-8000-00000000000c';
const DISPENSARY_ID = '01900000-0000-7000-8000-00000000000d';

function envelope(event: RealtimeEnvelope['event']): RealtimeEnvelope {
  return {
    id: ENV_ID,
    emittedAt: '2026-05-19T12:00:00.000Z',
    source: 'api',
    event,
  };
}

describe('routeEnvelope', () => {
  it('routes order:created to the vendor dispensary room only', () => {
    const out = routeEnvelope(
      envelope({
        type: 'order:created',
        payload: {
          orderId: ORDER_ID,
          customerId: CUSTOMER_ID,
          dispensaryId: DISPENSARY_ID,
          shortCode: 'ABC-123',
          totalCents: 4200,
          status: 'pending_acceptance',
          placedAt: '2026-05-19T12:00:00.000Z',
        },
      }),
    );
    expect(out).toHaveLength(1);
    expect(out[0]?.namespace).toBe('/vendor');
    expect(out[0]?.room).toBe(`dispensary:${DISPENSARY_ID}`);
    expect(out[0]?.eventName).toBe('order:created');
    expect(out[0]?.payload.envelopeId).toBe(ENV_ID);
  });

  it('routes order:status_changed to customer + vendor + driver when driver assigned', () => {
    const out = routeEnvelope(
      envelope({
        type: 'order:status_changed',
        payload: {
          orderId: ORDER_ID,
          customerId: CUSTOMER_ID,
          dispensaryId: DISPENSARY_ID,
          driverId: DRIVER_ID,
          fromStatus: 'picked_up',
          toStatus: 'en_route_dropoff',
          changedAt: '2026-05-19T12:00:00.000Z',
        },
      }),
    );
    expect(out.map((b) => b.namespace)).toEqual(['/customer', '/vendor', '/driver']);
  });

  it('omits the driver broadcast when driverId is null', () => {
    const out = routeEnvelope(
      envelope({
        type: 'order:status_changed',
        payload: {
          orderId: ORDER_ID,
          customerId: CUSTOMER_ID,
          dispensaryId: DISPENSARY_ID,
          driverId: null,
          fromStatus: 'placed',
          toStatus: 'accepted',
          changedAt: '2026-05-19T12:00:00.000Z',
        },
      }),
    );
    expect(out.map((b) => b.namespace)).toEqual(['/customer', '/vendor']);
  });

  it('adds a namespace-wide delivery:claimed when an order leaves awaiting_driver (driver claimed)', () => {
    const out = routeEnvelope(
      envelope({
        type: 'order:status_changed',
        payload: {
          orderId: ORDER_ID,
          customerId: CUSTOMER_ID,
          dispensaryId: DISPENSARY_ID,
          driverId: DRIVER_ID,
          fromStatus: 'awaiting_driver',
          toStatus: 'driver_assigned',
          changedAt: '2026-05-19T12:00:00.000Z',
        },
      }),
    );
    // customer + vendor + the assigned driver's room + the open-pool
    // pin-removal broadcast to the whole /driver namespace.
    expect(out.map((b) => b.namespace)).toEqual(['/customer', '/vendor', '/driver', '/driver']);
    const claimed = out[3];
    expect(claimed?.eventName).toBe('delivery:claimed');
    expect(claimed?.room).toBeNull();
    expect(claimed?.payload).toEqual({ orderId: ORDER_ID, envelopeId: ENV_ID });
  });

  it('broadcasts delivery:claimed even when the order was canceled out of awaiting_driver (no driver)', () => {
    const out = routeEnvelope(
      envelope({
        type: 'order:status_changed',
        payload: {
          orderId: ORDER_ID,
          customerId: CUSTOMER_ID,
          dispensaryId: DISPENSARY_ID,
          driverId: null,
          fromStatus: 'awaiting_driver',
          toStatus: 'canceled',
          changedAt: '2026-05-19T12:00:00.000Z',
        },
      }),
    );
    // No per-driver room (driverId null), but the pin must still clear
    // from every dasher's map.
    expect(out.map((b) => b.namespace)).toEqual(['/customer', '/vendor', '/driver']);
    const claimed = out[2];
    expect(claimed?.eventName).toBe('delivery:claimed');
    expect(claimed?.room).toBeNull();
  });

  it('does not broadcast delivery:claimed for transitions that do not leave awaiting_driver', () => {
    const out = routeEnvelope(
      envelope({
        type: 'order:status_changed',
        payload: {
          orderId: ORDER_ID,
          customerId: CUSTOMER_ID,
          dispensaryId: DISPENSARY_ID,
          driverId: DRIVER_ID,
          fromStatus: 'driver_assigned',
          toStatus: 'en_route_pickup',
          changedAt: '2026-05-19T12:00:00.000Z',
        },
      }),
    );
    expect(out.some((b) => b.eventName === 'delivery:claimed')).toBe(false);
  });

  it('drops driver:location when no customer or dispensary is assigned (driver on duty, no order)', () => {
    const out = routeEnvelope(
      envelope({
        type: 'driver:location',
        payload: {
          driverId: DRIVER_ID,
          orderId: null,
          customerId: null,
          dispensaryId: null,
          lat: 44.978,
          lng: -93.265,
          accuracyMeters: 10,
          speedMps: 5,
          headingDeg: 90,
          recordedAt: '2026-05-19T12:00:00.000Z',
        },
      }),
    );
    expect(out).toEqual([]);
  });

  it('routes driver:location to the assigned customer AND the fulfilling dispensary', () => {
    const out = routeEnvelope(
      envelope({
        type: 'driver:location',
        payload: {
          driverId: DRIVER_ID,
          orderId: ORDER_ID,
          customerId: CUSTOMER_ID,
          dispensaryId: DISPENSARY_ID,
          lat: 44.978,
          lng: -93.265,
          accuracyMeters: 10,
          speedMps: 5,
          headingDeg: 90,
          recordedAt: '2026-05-19T12:00:00.000Z',
        },
      }),
    );
    expect(out).toHaveLength(2);
    expect(out[0]?.namespace).toBe('/customer');
    expect(out[0]?.room).toBe(`user:${CUSTOMER_ID}`);
    expect(out[1]?.namespace).toBe('/vendor');
    expect(out[1]?.room).toBe(`dispensary:${DISPENSARY_ID}`);
    // Same wire shape on both legs; the portal filters by orderId.
    expect(out[1]?.eventName).toBe('driver:location');
    expect(out[1]?.payload).toMatchObject({ orderId: ORDER_ID, envelopeId: ENV_ID });
  });

  it('routes driver:location to the customer only when no dispensary is present', () => {
    const out = routeEnvelope(
      envelope({
        type: 'driver:location',
        payload: {
          driverId: DRIVER_ID,
          orderId: ORDER_ID,
          customerId: CUSTOMER_ID,
          dispensaryId: null,
          lat: 44.978,
          lng: -93.265,
          accuracyMeters: 10,
          speedMps: 5,
          headingDeg: 90,
          recordedAt: '2026-05-19T12:00:00.000Z',
        },
      }),
    );
    expect(out.map((b) => b.namespace)).toEqual(['/customer']);
  });

  it('routes offer:new to the targeted driver room', () => {
    const out = routeEnvelope(
      envelope({
        type: 'offer:new',
        payload: {
          offerId: '01900000-0000-7000-8000-00000000000e',
          orderId: ORDER_ID,
          driverId: DRIVER_ID,
          expiresAt: '2026-05-19T12:01:00.000Z',
          payoutEstimateCents: 850,
          distanceMiles: 2.4,
        },
      }),
    );
    expect(out).toHaveLength(1);
    expect(out[0]?.namespace).toBe('/driver');
    expect(out[0]?.room).toBe(`driver:${DRIVER_ID}`);
  });

  it('routes offer:expired to the targeted driver room', () => {
    const out = routeEnvelope(
      envelope({
        type: 'offer:expired',
        payload: {
          offerId: '01900000-0000-7000-8000-00000000000f',
          orderId: ORDER_ID,
          driverId: DRIVER_ID,
          expiredAt: '2026-05-19T12:01:00.000Z',
        },
      }),
    );
    expect(out).toHaveLength(1);
    expect(out[0]?.eventName).toBe('offer:expired');
  });

  it('routes driver:shift_ended to the affected driver room only', () => {
    const out = routeEnvelope(
      envelope({
        type: 'driver:shift_ended',
        payload: {
          driverId: DRIVER_ID,
          shiftId: '01900000-0000-7000-8000-000000000010',
          reason: 'inactivity_timeout',
          endedAt: '2026-05-19T12:45:00.000Z',
        },
      }),
    );
    expect(out).toHaveLength(1);
    expect(out[0]?.namespace).toBe('/driver');
    expect(out[0]?.room).toBe(`driver:${DRIVER_ID}`);
    expect(out[0]?.eventName).toBe('driver:shift_ended');
    expect(out[0]?.payload).toMatchObject({
      driverId: DRIVER_ID,
      reason: 'inactivity_timeout',
      envelopeId: ENV_ID,
    });
  });

  it('routes customer:eta_updated only to the assigned customer room', () => {
    const out = routeEnvelope(
      envelope({
        type: 'customer:eta_updated',
        payload: {
          orderId: ORDER_ID,
          customerId: CUSTOMER_ID,
          driverId: DRIVER_ID,
          etaSeconds: 540.5,
          distanceMeters: 3210,
          source: 'mapbox',
          computedAt: '2026-05-19T12:00:01.000Z',
        },
      }),
    );
    expect(out).toHaveLength(1);
    expect(out[0]?.namespace).toBe('/customer');
    expect(out[0]?.room).toBe(`user:${CUSTOMER_ID}`);
    expect(out[0]?.eventName).toBe('customer:eta_updated');
    expect(out[0]?.payload).toMatchObject({
      orderId: ORDER_ID,
      etaSeconds: 540.5,
      source: 'mapbox',
      envelopeId: ENV_ID,
    });
  });
});
