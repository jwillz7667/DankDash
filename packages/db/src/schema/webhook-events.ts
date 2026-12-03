import { sql } from 'drizzle-orm';
import { check, index, integer, pgTable, text, timestamp } from 'drizzle-orm/pg-core';

/**
 * Idempotency record for inbound provider webhooks.
 *
 * The webhook controller inserts a row keyed by the provider-assigned
 * `eventId` before applying side effects. A primary-key conflict on
 * re-delivery short-circuits the request to a 204 so Aeropay's retry
 * queue drains without re-running the handler. Rows are TTL'd at 30 days
 * via the nightly cleanup job in apps/workers — `expires_at` carries the
 * deadline; the index keeps the purge selective.
 *
 * `event_id` is the PK because Aeropay event ids are globally unique. The
 * `provider` column is recorded for observability and lets a future second
 * provider land as a column-default migration rather than a PK rewrite.
 */
export const webhookEventsProcessed = pgTable(
  'webhook_events_processed',
  {
    eventId: text('event_id').primaryKey(),
    provider: text('provider').notNull(),
    eventType: text('event_type').notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    /**
     * Handler outcome (0031). `processing` while a delivery is being applied,
     * `processed` once the handler returned, `failed` when it threw. Only a
     * `processed` row (or a fresh `processing` claim) short-circuits a
     * redelivery; `failed` and stale `processing` rows are reclaimed.
     */
    status: text('status', { enum: ['processing', 'processed', 'failed'] })
      .notNull()
      .default('processed'),
    attempts: integer('attempts').notNull().default(1),
    lastError: text('last_error'),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [
    index('webhook_events_processed_expires_at_idx').on(table.expiresAt),
    check(
      'webhook_events_processed_status_chk',
      sql`${table.status} IN ('processing', 'processed', 'failed')`,
    ),
  ],
);

export type WebhookEventProcessed = typeof webhookEventsProcessed.$inferSelect;
export type NewWebhookEventProcessed = typeof webhookEventsProcessed.$inferInsert;
