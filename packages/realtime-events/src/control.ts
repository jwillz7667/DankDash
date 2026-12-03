/**
 * Realtime CONTROL channel (audit 2026-12-02, M-6).
 *
 * Fan-out events go through the durable `dankdash:realtime` stream, where
 * each entry is handled by exactly one realtime pod (consumer group) and
 * re-broadcast through the Socket.io Redis adapter. Evictions are different:
 * every pod must drop ITS OWN sockets for a revoked session or a removed
 * staff member. So they ride plain Redis pub/sub on a separate channel that
 * every pod subscribes to.
 *
 * Pub/sub is fire-and-forget. A pod that is reconnecting to Redis can miss
 * an eviction; that is bounded because realtime also disconnects every
 * socket when its access token expires and re-checks session revocation on
 * every new connection.
 */
import { ValidationError } from '@dankdash/types';
import { z } from 'zod';
import type { Redis } from 'ioredis';

export const REALTIME_CONTROL_CHANNEL = 'dankdash:realtime:control';

const uuid = z.string().uuid();

export const realtimeControlMessageSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('session_revoked'),
      sessionIds: z.array(uuid).min(1).max(1_000),
    })
    .strict(),
  z
    .object({
      type: z.literal('staff_removed'),
      dispensaryId: uuid,
      userId: uuid,
    })
    .strict(),
]);

export type RealtimeControlMessage = z.infer<typeof realtimeControlMessageSchema>;

/** Validates then publishes. Returns the number of subscribers reached. */
export async function publishRealtimeControl(
  redis: Pick<Redis, 'publish'>,
  message: RealtimeControlMessage,
): Promise<number> {
  const parsed = realtimeControlMessageSchema.parse(message);
  return redis.publish(REALTIME_CONTROL_CHANNEL, JSON.stringify(parsed));
}

/** Parses a raw pub/sub payload; throws ValidationError on anything else. */
export function decodeRealtimeControl(raw: string): RealtimeControlMessage {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (err) {
    throw new ValidationError('realtime control message is not JSON', {}, err);
  }
  const result = realtimeControlMessageSchema.safeParse(json);
  if (!result.success) {
    throw new ValidationError('realtime control message failed schema validation', {
      issues: result.error.issues.map((i) => i.message),
    });
  }
  return result.data;
}
