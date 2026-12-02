/**
 * NotificationDispatcher — Nest provider around the shared dispatcher in
 * `@dankdash/notifications`.
 *
 * The fan-out logic (dedupe reserve/commit/release, render + redacted
 * persistence, per-channel delivery, APNs token retirement) lives in the
 * package so the workers process (Metrc escalation, driver offer pushes)
 * runs the exact same code. This class only adapts Nest's logger and
 * makes the dispatcher injectable.
 *
 * Listeners that call this dispatcher (`@OnEvent` handlers) never await
 * the promise; the order transition is already durable when the event
 * fires and the notification path must not block the HTTP response.
 */
import {
  NotificationDispatcher as CoreNotificationDispatcher,
  type NotificationDispatcherDeps as CoreNotificationDispatcherDeps,
} from '@dankdash/notifications';
import { Injectable, Logger } from '@nestjs/common';

export type {
  DispatchChannelResult,
  DispatchInput,
  DispatchOutcome,
  NotificationDispatcherConfig,
  PushAppVariant,
} from '@dankdash/notifications';

export type NotificationDispatcherDeps = Omit<CoreNotificationDispatcherDeps, 'logger'>;

@Injectable()
export class NotificationDispatcher extends CoreNotificationDispatcher {
  constructor(deps: NotificationDispatcherDeps) {
    const logger = new Logger(NotificationDispatcher.name);
    super({
      ...deps,
      logger: {
        debug: (message: string) => {
          logger.debug(message);
        },
        info: (message: string) => {
          logger.log(message);
        },
        warn: (message: string) => {
          logger.warn(message);
        },
      },
    });
  }
}
