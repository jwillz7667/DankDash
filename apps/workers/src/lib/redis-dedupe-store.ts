/**
 * Redis implementation of the notification dedupe store for the workers
 * process. Same key layout and semantics as the API's
 * `RedisNotificationDedupeStore` (reserve with NX, commit for the full
 * window, release on failure), so a notification dispatched from either
 * process dedupes against the other.
 */
import { type NotificationDedupeStore } from '@dankdash/notifications';
import { type Redis } from 'ioredis';

export const NOTIFICATION_DEDUPE_PREFIX = 'notif:dedupe:';

export class RedisDedupeStore implements NotificationDedupeStore {
  constructor(
    private readonly redis: Pick<Redis, 'set' | 'del'>,
    private readonly keyPrefix = NOTIFICATION_DEDUPE_PREFIX,
  ) {}

  async acquire(key: string, ttlSeconds: number): Promise<boolean> {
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
