/**
 * Driver push for new dispatch offers (audit Info: the `dispatch.offer`
 * template existed but was never dispatched, so drivers only learned about
 * offers through an open socket or polling).
 *
 * Wraps the realtime publisher handed to the dispatch job: every
 * `offer:new` event that is published also sends the `dispatch.offer` push
 * to the offered driver's driver-app devices. The push is fire-and-forget
 * with its own error handling, so a slow or failing APNs call never delays
 * the dispatch tick or the realtime publish.
 */
import { type Logger } from '@dankdash/config';
import {
  type DispensariesRepository,
  type DriversRepository,
  type OrdersRepository,
} from '@dankdash/db';
import {
  type DispatchInput,
  type DispatchOutcome,
  type NotificationTemplateKey,
} from '@dankdash/notifications';
import { type OfferNewPayload, type PublishRealtimeEventInput } from '@dankdash/realtime-events';

export interface OfferPushDispatcher {
  dispatch<TKey extends NotificationTemplateKey>(
    input: DispatchInput<TKey>,
  ): Promise<DispatchOutcome>;
}

export interface OfferPushDeps {
  readonly dispatcher: OfferPushDispatcher;
  readonly drivers: DriversRepository;
  readonly orders: OrdersRepository;
  readonly dispensaries: DispensariesRepository;
  readonly logger: Logger;
  readonly clock?: () => Date;
}

/** Sends the `dispatch.offer` push for one offer. Never throws. */
export async function pushOfferToDriver(
  deps: OfferPushDeps,
  offer: OfferNewPayload,
): Promise<void> {
  try {
    const [driver, order] = await Promise.all([
      deps.drivers.findById(offer.driverId),
      deps.orders.findById(offer.orderId),
    ]);
    if (driver === null || order === null) {
      deps.logger.warn(
        { event: 'offer_push.skipped', offerId: offer.offerId, driverFound: driver !== null },
        'offer push skipped: driver or order not found',
      );
      return;
    }
    const dispensary = await deps.dispensaries.findById(order.dispensaryId);
    const now = (deps.clock ?? ((): Date => new Date()))();
    const expiresInSeconds = Math.max(
      0,
      Math.round((new Date(offer.expiresAt).getTime() - now.getTime()) / 1000),
    );
    await deps.dispatcher.dispatch({
      userId: driver.userId,
      templateKey: 'dispatch.offer',
      payload: {
        offerId: offer.offerId,
        orderId: offer.orderId,
        shortCode: order.shortCode,
        dispensaryName:
          dispensary === null ? 'A dispensary' : (dispensary.dba ?? dispensary.legalName),
        distanceMiles: offer.distanceMiles,
        expiresInSeconds,
      },
      appVariant: 'driver',
      idempotencyKey: offer.offerId,
    });
  } catch (err) {
    deps.logger.warn(
      {
        event: 'offer_push.failed',
        offerId: offer.offerId,
        err: err instanceof Error ? err.message : String(err),
      },
      'offer push failed; driver still sees the offer via realtime and polling',
    );
  }
}

/**
 * Decorates a realtime publisher: publishes as before, and for `offer:new`
 * events also kicks off the driver push. `track` lets the caller keep the
 * push promise for graceful shutdown.
 */
export function withOfferPush(
  publish: (input: PublishRealtimeEventInput) => Promise<string>,
  deps: OfferPushDeps,
  track: (pending: Promise<void>) => void = (): void => undefined,
): (input: PublishRealtimeEventInput) => Promise<string> {
  return async (input) => {
    const id = await publish(input);
    if (input.event.type === 'offer:new') {
      track(pushOfferToDriver(deps, input.event.payload));
    }
    return id;
  };
}
