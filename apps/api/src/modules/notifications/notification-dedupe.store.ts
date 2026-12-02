/**
 * Redis-backed dedupe store for the notification dispatcher.
 *
 * Lifecycle of a key (audit M-25):
 *   1. `acquire` — `SET key 1 EX <in-flight ttl> NX`. Reserves the
 *      (userId, templateKey, idempotencyKey) tuple for the few minutes a
 *      dispatch takes, so a concurrent duplicate is skipped.
 *   2. `commit` — `SET key 1 EX <24h>` once at least one channel delivered.
 *      Replays inside the spec §5.2 idempotency window are skipped.
 *   3. `release` — `DEL key` when every channel failed, so a retry of the
 *      same event can deliver instead of being suppressed for a day.
 *
 * The interface lives in `@dankdash/notifications`; tests swap in an
 * in-memory implementation.
 */
import type { NotificationDedupeStore } from '@dankdash/notifications';
import type { Redis } from 'ioredis';

export type { NotificationDedupeStore } from '@dankdash/notifications';

export class RedisNotificationDedupeStore implements NotificationDedupeStore {
  constructor(
    private readonly redis: Redis,
    private readonly keyPrefix = 'notif:dedupe:',
  ) {}

  async acquire(key: string, ttlSeconds: number): Promise<boolean> {
    // ioredis returns 'OK' on success, null when NX rejected the write.
    // The single `SET key value EX ttl NX` is atomic; splitting SET and
    // EXPIRE would risk orphaned keys on a mid-flight crash.
    const result = await this.redis.set(`${this.keyPrefix}${key}`, '1', 'EX', ttlSeconds, 'NX');
    return result === 'OK';
  }

  async commit(key: string, ttlSeconds: number): Promise<void> {
    await this.redis.set(`${this.keyPrefix}${key}`, '1', 'EX', ttlSeconds);
  }

  async release(key: string): Promise<void> {
    await this.redis.del(`${this.keyPrefix}${key}`);
  }
}
