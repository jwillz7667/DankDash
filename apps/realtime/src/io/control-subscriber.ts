/**
 * Realtime control-channel subscriber (M-6).
 *
 * The API publishes evictions on REALTIME_CONTROL_CHANNEL (Redis pub/sub):
 *
 *   session_revoked { sessionIds } → every socket, on every namespace, that
 *                                    authenticated with one of those sessions
 *                                    is disconnected (logout, refresh reuse,
 *                                    password reset, MFA change).
 *   staff_removed { dispensaryId, userId } → that member's /vendor sockets
 *                                    for that dispensary are disconnected; a
 *                                    reconnect re-resolves memberships
 *                                    without the removed store.
 *
 * Every pod subscribes and acts on its OWN sockets (`.local`), because every
 * pod receives the pub/sub message. Using the cluster-wide operator here
 * would make N pods each broadcast the same disconnect N times.
 *
 * Needs a dedicated connection: a subscribed ioredis client cannot issue
 * other commands.
 */
import {
  decodeRealtimeControl,
  REALTIME_CONTROL_CHANNEL,
  type RealtimeControlMessage,
} from '@dankdash/realtime-events';
import { sessionRoom, vendorMemberRoom } from './rooms.js';
import type { Logger } from '@dankdash/config';
import type { Redis } from 'ioredis';
import type { Server } from 'socket.io';

const NAMESPACES = ['/customer', '/vendor', '/driver'] as const;

export interface ControlSubscriberOptions {
  readonly subscriber: Redis;
  readonly io: Server;
  readonly logger: Logger;
}

export interface ControlSubscriber {
  stop(): Promise<void>;
}

/** Applies one decoded control message to this pod's sockets. */
export function applyControlMessage(io: Server, message: RealtimeControlMessage): void {
  switch (message.type) {
    case 'session_revoked': {
      const rooms = message.sessionIds.map(sessionRoom);
      for (const ns of NAMESPACES) {
        io.of(ns).local.in(rooms).disconnectSockets(true);
      }
      return;
    }
    case 'staff_removed': {
      io.of('/vendor')
        .local.in(vendorMemberRoom(message.dispensaryId, message.userId))
        .disconnectSockets(true);
      return;
    }
    default: {
      const _exhaustive: never = message;
      return _exhaustive;
    }
  }
}

export async function startControlSubscriber(
  options: ControlSubscriberOptions,
): Promise<ControlSubscriber> {
  const { subscriber, io, logger } = options;
  subscriber.on('message', (channel: string, raw: string) => {
    if (channel !== REALTIME_CONTROL_CHANNEL) return;
    let message: RealtimeControlMessage;
    try {
      message = decodeRealtimeControl(raw);
    } catch (err) {
      logger.warn(
        {
          event: 'realtime.control.decode_failed',
          err: err instanceof Error ? err.message : String(err),
        },
        'realtime: dropping malformed control message',
      );
      return;
    }
    applyControlMessage(io, message);
    logger.info(
      { event: 'realtime.control.applied', type: message.type },
      'realtime: applied control message',
    );
  });
  await subscriber.subscribe(REALTIME_CONTROL_CHANNEL);
  return {
    stop: async (): Promise<void> => {
      if (subscriber.status === 'end' || subscriber.status === 'wait') return;
      await subscriber.unsubscribe(REALTIME_CONTROL_CHANNEL);
      await subscriber.quit();
    },
  };
}
