import { RepositoryError } from '@dankdash/types';
import { and, desc, eq, isNull, ne, sql } from 'drizzle-orm';
import {
  notificationPreferences,
  notifications,
  pushTokens,
  type NewNotification,
  type NewPushToken,
  type Notification,
  type NotificationPreference,
  type PushToken,
} from '../schema/notifications.js';
import { BaseRepository, newId } from './base.js';

/**
 * The `notifications` table is partitioned monthly by `created_at`. Lookups
 * by id alone are valid but Postgres must scan every partition — favour
 * filters that include the user and a date range when possible.
 */
export class NotificationsRepository extends BaseRepository {
  async listForUser(userId: string, limit = 100): Promise<readonly Notification[]> {
    return this.db
      .select()
      .from(notifications)
      .where(eq(notifications.userId, userId))
      .orderBy(desc(notifications.createdAt))
      .limit(limit);
  }

  async listUnreadForUser(userId: string, limit = 100): Promise<readonly Notification[]> {
    return this.db
      .select()
      .from(notifications)
      .where(and(eq(notifications.userId, userId), isNull(notifications.readAt)))
      .orderBy(desc(notifications.createdAt))
      .limit(limit);
  }

  async create(
    input: Omit<NewNotification, 'id'> & { readonly id?: string },
  ): Promise<Notification> {
    const [row] = await this.db
      .insert(notifications)
      .values({ ...input, id: input.id ?? newId() })
      .returning();
    if (row === undefined) throw new RepositoryError('notifications insert returned no row');
    return row;
  }

  async markSent(id: string, providerRef: string, sentAt = new Date()): Promise<void> {
    await this.db
      .update(notifications)
      .set({ sentAt, providerRef })
      .where(eq(notifications.id, id));
  }

  async markDelivered(id: string, deliveredAt = new Date()): Promise<void> {
    await this.db.update(notifications).set({ deliveredAt }).where(eq(notifications.id, id));
  }

  async markRead(id: string, readAt = new Date()): Promise<void> {
    await this.db.update(notifications).set({ readAt }).where(eq(notifications.id, id));
  }

  async markFailed(id: string, error: string): Promise<void> {
    await this.db.update(notifications).set({ error }).where(eq(notifications.id, id));
  }
}

export class PushTokensRepository extends BaseRepository {
  async findById(id: string): Promise<PushToken | null> {
    const [row] = await this.db.select().from(pushTokens).where(eq(pushTokens.id, id)).limit(1);
    return row ?? null;
  }

  async listActiveForUser(userId: string, appVariant?: string): Promise<readonly PushToken[]> {
    const where =
      appVariant === undefined
        ? and(eq(pushTokens.userId, userId), eq(pushTokens.isActive, true))
        : and(
            eq(pushTokens.userId, userId),
            eq(pushTokens.appVariant, appVariant),
            eq(pushTokens.isActive, true),
          );
    return this.db.select().from(pushTokens).where(where);
  }

  /**
   * Idempotent register-or-refresh by (user_id, device_id, app_variant) — when
   * a user reinstalls or rotates the APNs token, the previous row is updated
   * in place rather than orphaned.
   */
  async upsert(input: Omit<NewPushToken, 'id'> & { readonly id?: string }): Promise<PushToken> {
    const [row] = await this.db
      .insert(pushTokens)
      .values({ ...input, id: input.id ?? newId() })
      .onConflictDoUpdate({
        target: [pushTokens.userId, pushTokens.deviceId, pushTokens.appVariant],
        set: {
          apnsToken: input.apnsToken,
          platform: input.platform,
          isActive: true,
          updatedAt: new Date(),
        },
      })
      .returning();
    if (row === undefined) throw new RepositoryError('push_tokens upsert returned no row');
    return row;
  }

  /**
   * Registers a device token so that exactly one active row holds it
   * (audit M-20). An APNs token identifies one app install on one device;
   * when user B signs in on a phone user A used, A's row for that token is
   * deactivated so A's order pushes stop landing on B's lock screen.
   *
   * Runs in one transaction under a transaction-scoped advisory lock keyed
   * on the token, so two concurrent registrations of the same token
   * serialize instead of both leaving an active row.
   */
  async registerExclusive(
    input: Omit<NewPushToken, 'id'> & { readonly id?: string },
  ): Promise<{ readonly row: PushToken; readonly deactivatedOthers: number }> {
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${input.apnsToken}))`);
      const [row] = await tx
        .insert(pushTokens)
        .values({ ...input, id: input.id ?? newId() })
        .onConflictDoUpdate({
          target: [pushTokens.userId, pushTokens.deviceId, pushTokens.appVariant],
          set: {
            apnsToken: input.apnsToken,
            platform: input.platform,
            isActive: true,
            updatedAt: new Date(),
          },
        })
        .returning();
      if (row === undefined) throw new RepositoryError('push_tokens upsert returned no row');
      const others = await tx
        .update(pushTokens)
        .set({ isActive: false, updatedAt: new Date() })
        .where(
          and(
            eq(pushTokens.apnsToken, input.apnsToken),
            eq(pushTokens.isActive, true),
            ne(pushTokens.id, row.id),
          ),
        )
        .returning({ id: pushTokens.id });
      return { row, deactivatedOthers: others.length };
    });
  }

  async deactivate(id: string): Promise<void> {
    await this.db
      .update(pushTokens)
      .set({ isActive: false, updatedAt: new Date() })
      .where(eq(pushTokens.id, id));
  }

  /**
   * Hard-deletes every push token a user registered — the push arm of
   * account deletion (audit M-19). APNs tokens identify a device, carry no
   * retention requirement, and must stop receiving pushes for a deleted
   * account. Returns rows deleted.
   */
  async deleteAllForUser(userId: string): Promise<number> {
    const rows = await this.db
      .delete(pushTokens)
      .where(eq(pushTokens.userId, userId))
      .returning({ id: pushTokens.id });
    return rows.length;
  }

  /** Every push-token row for a user (active or not) — data export. */
  async listAllForUser(userId: string): Promise<readonly PushToken[]> {
    return this.db
      .select()
      .from(pushTokens)
      .where(eq(pushTokens.userId, userId))
      .orderBy(desc(pushTokens.createdAt));
  }

  async deactivateByApnsToken(apnsToken: string): Promise<number> {
    const rows = await this.db
      .update(pushTokens)
      .set({ isActive: false, updatedAt: new Date() })
      .where(and(eq(pushTokens.apnsToken, apnsToken), eq(pushTokens.isActive, true)))
      .returning({ id: pushTokens.id });
    return rows.length;
  }
}

/**
 * One row per user. `findByUserId` returns `null` when the user has never
 * touched their preferences — callers treat that as "all defaults" rather
 * than synthesizing a row, so the dispatcher's deliver-everything fallback
 * and the read API's effective-defaults projection stay the single owners
 * of that policy.
 */
export class NotificationPreferencesRepository extends BaseRepository {
  async findByUserId(userId: string): Promise<NotificationPreference | null> {
    const [row] = await this.db
      .select()
      .from(notificationPreferences)
      .where(eq(notificationPreferences.userId, userId))
      .limit(1);
    return row ?? null;
  }

  /**
   * Insert-or-patch the user's single preferences row. Only the fields
   * present in `patch` are written; omitted fields fall to their column
   * default on insert and are left untouched on update — so a PATCH that
   * flips one toggle never silently resets the others. `updated_at` is
   * always bumped so the conflict path is never an empty SET.
   */
  async upsert(input: {
    readonly userId: string;
    readonly orderUpdatesEnabled?: boolean;
    readonly promotionsEnabled?: boolean;
    readonly pushEnabled?: boolean;
    readonly smsEnabled?: boolean;
    readonly emailEnabled?: boolean;
  }): Promise<NotificationPreference> {
    const patch = {
      ...(input.orderUpdatesEnabled !== undefined
        ? { orderUpdatesEnabled: input.orderUpdatesEnabled }
        : {}),
      ...(input.promotionsEnabled !== undefined
        ? { promotionsEnabled: input.promotionsEnabled }
        : {}),
      ...(input.pushEnabled !== undefined ? { pushEnabled: input.pushEnabled } : {}),
      ...(input.smsEnabled !== undefined ? { smsEnabled: input.smsEnabled } : {}),
      ...(input.emailEnabled !== undefined ? { emailEnabled: input.emailEnabled } : {}),
    };
    const [row] = await this.db
      .insert(notificationPreferences)
      .values({ id: newId(), userId: input.userId, ...patch })
      .onConflictDoUpdate({
        target: notificationPreferences.userId,
        set: { ...patch, updatedAt: new Date() },
      })
      .returning();
    if (row === undefined) {
      throw new RepositoryError('notification_preferences upsert returned no row');
    }
    return row;
  }
}
