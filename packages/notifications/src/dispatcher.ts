/**
 * NotificationDispatcher — the single fan-out chokepoint every
 * notification flows through, in the API (wrapped as a Nest provider in
 * `apps/api/src/modules/notifications`) and in the workers (Metrc
 * escalation, driver offer pushes). It lives here, framework-free, so both
 * processes share one implementation instead of two drifting copies.
 *
 * Per dispatch:
 *   1. **Reserve the dedupe key** for a short in-flight window. A second
 *      dispatch of the same (user, template, idempotencyKey) while the
 *      first is running, or after it delivered, is skipped.
 *   2. **Render once** via `renderTemplate()`, and separately render a
 *      **redacted** copy (see `redaction.ts`) — the copy is what gets
 *      persisted in `notifications.payload`, so secrets such as password
 *      reset codes never land in the database (audit M-25).
 *   3. **Fan out per channel**, honouring the user's preferences. Every
 *      attempted channel writes one `notifications` row.
 *   4. **Commit or release the dedupe key** (audit M-25). If at least one
 *      channel delivered (or was intentionally suppressed), the key is
 *      committed for the full TTL. If every attempted channel failed, the
 *      key is released so a retry of the same event can deliver.
 *   5. **Retire dead APNs tokens** reported by the provider, per device.
 */
import { isNotificationDeliverable, type NotificationPreferenceState } from './preferences.js';
import { type NotificationProvider } from './providers/provider.js';
import { redactTemplatePayload } from './redaction.js';
import { renderTemplate, type TemplatePayloads } from './templates/index.js';
import type {
  NotificationChannel,
  NotificationTemplateKey,
  ProviderSendResult,
  Recipient,
  RenderedNotification,
} from './types.js';

export type PushAppVariant = 'consumer' | 'driver';

/**
 * Dedupe store contract. `acquire` is an atomic set-if-absent with a TTL;
 * `commit` extends a held key to the full window; `release` drops it.
 */
export interface NotificationDedupeStore {
  acquire(key: string, ttlSeconds: number): Promise<boolean>;
  commit(key: string, ttlSeconds: number): Promise<void>;
  release(key: string): Promise<void>;
}

/** Narrow views of the @dankdash/db repositories the dispatcher uses. */
export interface DispatcherNotificationStore {
  create(input: {
    readonly userId: string;
    readonly channel: NotificationChannel;
    readonly templateKey: string;
    readonly payload: Record<string, unknown>;
  }): Promise<{ readonly id: string }>;
  markSent(id: string, providerRef: string): Promise<unknown>;
  markFailed(id: string, error: string): Promise<unknown>;
}

export interface DispatcherPreferenceStore {
  findByUserId(userId: string): Promise<NotificationPreferenceState | null>;
}

export interface DispatcherPushTokenStore {
  listActiveForUser(
    userId: string,
    appVariant?: PushAppVariant,
  ): Promise<readonly { readonly apnsToken: string }[]>;
  deactivateByApnsToken(apnsToken: string): Promise<number>;
}

export interface DispatcherUserStore {
  findById(id: string): Promise<{ readonly email: string; readonly phone: string | null } | null>;
}

export interface DispatcherLogger {
  debug(message: string): void;
  info(message: string): void;
  warn(message: string): void;
}

export interface NotificationDispatcherConfig {
  /** APNs topic (bundle id) per app variant. */
  readonly apnsBundleIdByAppVariant: Readonly<Record<PushAppVariant, string>>;
  /** Idempotency window once a notification was delivered, per spec §5.2. */
  readonly dedupeTtlSeconds: number;
  /**
   * How long a dispatch holds the key while it is running. Long enough to
   * cover the slowest provider call; short enough that a crashed
   * dispatcher does not block a retry for a day. Defaults to 5 minutes.
   */
  readonly inFlightTtlSeconds?: number;
}

export interface NotificationDispatcherDeps {
  readonly config: NotificationDispatcherConfig;
  readonly dedupe: NotificationDedupeStore;
  readonly notifications: DispatcherNotificationStore;
  readonly notificationPreferences: DispatcherPreferenceStore;
  readonly pushTokens: DispatcherPushTokenStore;
  readonly users: DispatcherUserStore;
  readonly logger: DispatcherLogger;
  readonly pushProvider?: NotificationProvider;
  readonly smsProvider?: NotificationProvider;
  readonly emailProvider?: NotificationProvider;
}

export interface DispatchInput<TKey extends NotificationTemplateKey> {
  readonly userId: string;
  readonly templateKey: TKey;
  readonly payload: TemplatePayloads[TKey];
  readonly appVariant: PushAppVariant;
  /**
   * Stable identifier for the originating event (for order transitions:
   * orderId, toStatus and the transition's eventId). Combined with userId
   * and templateKey to form the dedupe key.
   */
  readonly idempotencyKey: string;
}

export type DispatchOutcome =
  | { readonly skipped: true; readonly reason: 'duplicate' | 'user_not_found' }
  | { readonly skipped: false; readonly results: ReadonlyArray<DispatchChannelResult> };

export interface DispatchChannelResult {
  readonly channel: RenderedNotification['channel'];
  /** Persisted row id, or null when suppressed by preferences (no row written). */
  readonly notificationId: string | null;
  readonly outcome:
    | ProviderSendResult
    | { readonly ok: false; readonly error: string }
    | { readonly ok: false; readonly suppressed: true };
}

const DEFAULT_IN_FLIGHT_TTL_SECONDS = 300;

export class NotificationDispatcher {
  constructor(private readonly deps: NotificationDispatcherDeps) {}

  async dispatch<TKey extends NotificationTemplateKey>(
    input: DispatchInput<TKey>,
  ): Promise<DispatchOutcome> {
    const { logger } = this.deps;
    const dedupKey = `${input.userId}:${input.templateKey}:${input.idempotencyKey}`;
    const inFlightTtl = this.deps.config.inFlightTtlSeconds ?? DEFAULT_IN_FLIGHT_TTL_SECONDS;
    const acquired = await this.deps.dedupe.acquire(dedupKey, inFlightTtl);
    if (!acquired) {
      logger.debug(`notifications: dedup hit for ${dedupKey}`);
      return { skipped: true, reason: 'duplicate' };
    }

    let results: DispatchChannelResult[] = [];
    try {
      const user = await this.deps.users.findById(input.userId);
      if (user === null) {
        logger.warn(`notifications: user ${input.userId} not found, skipping ${input.templateKey}`);
        // Nothing will ever deliver to a missing user; keep the key so a
        // replayed event does not repeat the lookup.
        await this.deps.dedupe.commit(dedupKey, this.deps.config.dedupeTtlSeconds);
        return { skipped: true, reason: 'user_not_found' };
      }

      const rendered = renderTemplate(input.templateKey, input.payload);
      const persisted = renderTemplate(
        input.templateKey,
        redactTemplatePayload(input.templateKey, input.payload),
      );
      const preferences = await this.deps.notificationPreferences.findByUserId(input.userId);

      results = [];
      for (const [i, notification] of rendered.entries()) {
        if (
          !isNotificationDeliverable({
            templateKey: input.templateKey,
            channel: notification.channel,
            preferences: preferences === null ? null : toPreferenceState(preferences),
          })
        ) {
          logger.debug(
            `notifications: suppressed ${notification.channel} for ${input.templateKey} (user ${input.userId} preference)`,
          );
          results.push({
            channel: notification.channel,
            notificationId: null,
            outcome: { ok: false, suppressed: true },
          });
          continue;
        }
        results.push(
          await this.deliverOne({
            userId: input.userId,
            templateKey: input.templateKey,
            appVariant: input.appVariant,
            userEmail: user.email,
            userPhone: user.phone,
            rendered: notification,
            /* c8 ignore next -- persisted and rendered come from the same template, so the lengths always match */
            persisted: persisted[i] ?? notification,
          }),
        );
      }
    } catch (err) {
      // Infrastructure failure mid-dispatch: free the key so the event can
      // be retried, then surface the error to the caller.
      await this.deps.dedupe.release(dedupKey);
      throw err;
    }

    if (results.length === 0 || results.some(isSettled)) {
      await this.deps.dedupe.commit(dedupKey, this.deps.config.dedupeTtlSeconds);
    } else {
      await this.deps.dedupe.release(dedupKey);
      logger.warn(
        `notifications: every channel failed for ${input.templateKey} (user ${input.userId}); dedupe key released for retry`,
      );
    }
    return { skipped: false, results };
  }

  private async deliverOne(input: {
    readonly userId: string;
    readonly templateKey: NotificationTemplateKey;
    readonly appVariant: PushAppVariant;
    readonly userEmail: string;
    readonly userPhone: string | null;
    readonly rendered: RenderedNotification;
    readonly persisted: RenderedNotification;
  }): Promise<DispatchChannelResult> {
    const { rendered } = input;

    const row = await this.deps.notifications.create({
      userId: input.userId,
      channel: rendered.channel,
      templateKey: input.templateKey,
      payload: serializeRendered(input.persisted),
    });

    const recipient = await this.resolveRecipient({
      userId: input.userId,
      appVariant: input.appVariant,
      channel: rendered.channel,
      email: input.userEmail,
      phone: input.userPhone,
    });

    if (recipient === null) {
      const error = `no recipient for channel ${rendered.channel}`;
      await this.deps.notifications.markFailed(row.id, error);
      return { channel: rendered.channel, notificationId: row.id, outcome: { ok: false, error } };
    }

    if (rendered.channel === 'in_app') {
      await this.deps.notifications.markSent(row.id, 'in_app');
      return {
        channel: 'in_app',
        notificationId: row.id,
        outcome: { ok: true, providerRef: 'in_app' },
      };
    }

    const provider = this.providerFor(rendered.channel);
    if (provider === undefined) {
      const error = `provider unavailable for channel ${rendered.channel}`;
      this.deps.logger.warn(`notifications: ${error} (notification ${row.id})`);
      await this.deps.notifications.markFailed(row.id, error);
      return { channel: rendered.channel, notificationId: row.id, outcome: { ok: false, error } };
    }

    const result = await provider.send(recipient, rendered);
    if (result.ok) {
      await this.deps.notifications.markSent(row.id, result.providerRef);
    } else {
      await this.deps.notifications.markFailed(row.id, result.error);
    }
    await this.retireTokens(result);
    return { channel: rendered.channel, notificationId: row.id, outcome: result };
  }

  private async retireTokens(result: ProviderSendResult): Promise<void> {
    const tokens = new Set<string>(result.retireApnsTokens ?? []);
    if (!result.ok && result.retireApnsToken !== undefined) tokens.add(result.retireApnsToken);
    for (const token of tokens) {
      const deactivated = await this.deps.pushTokens.deactivateByApnsToken(token);
      if (deactivated > 0) {
        this.deps.logger.info(
          `notifications: retired ${String(deactivated)} apns token row(s) rejected by APNs`,
        );
      }
    }
  }

  private providerFor(
    channel: Exclude<RenderedNotification['channel'], 'in_app'>,
  ): NotificationProvider | undefined {
    switch (channel) {
      case 'push':
        return this.deps.pushProvider;
      case 'sms':
        return this.deps.smsProvider;
      case 'email':
        return this.deps.emailProvider;
    }
  }

  private async resolveRecipient(input: {
    readonly userId: string;
    readonly appVariant: PushAppVariant;
    readonly channel: RenderedNotification['channel'];
    readonly email: string;
    readonly phone: string | null;
  }): Promise<Recipient | null> {
    switch (input.channel) {
      case 'push': {
        const tokens = await this.deps.pushTokens.listActiveForUser(input.userId, input.appVariant);
        if (tokens.length === 0) return null;
        return {
          channel: 'push',
          userId: input.userId,
          apnsTokens: tokens.map((t) => t.apnsToken),
          bundleId: this.deps.config.apnsBundleIdByAppVariant[input.appVariant],
        };
      }
      case 'sms': {
        if (input.phone === null) return null;
        return { channel: 'sms', userId: input.userId, phoneE164: input.phone };
      }
      case 'email':
        return { channel: 'email', userId: input.userId, emailAddress: input.email };
      case 'in_app':
        return { channel: 'in_app', userId: input.userId };
    }
  }
}

/** Delivered, or intentionally not delivered (preferences). Either way: do not resend. */
function isSettled(result: DispatchChannelResult): boolean {
  if (result.outcome.ok) return true;
  return 'suppressed' in result.outcome;
}

/**
 * Projects a preferences row onto the policy's structural shape so a
 * future column cannot leak into a delivery decision.
 */
function toPreferenceState(row: NotificationPreferenceState): NotificationPreferenceState {
  return {
    orderUpdatesEnabled: row.orderUpdatesEnabled,
    promotionsEnabled: row.promotionsEnabled,
    pushEnabled: row.pushEnabled,
    smsEnabled: row.smsEnabled,
    emailEnabled: row.emailEnabled,
  };
}

export function serializeRendered(rendered: RenderedNotification): Record<string, unknown> {
  switch (rendered.channel) {
    case 'push':
      return {
        channel: rendered.channel,
        title: rendered.title,
        body: rendered.body,
        data: { ...rendered.data },
        contentAvailable: rendered.contentAvailable,
        ...(rendered.collapseId !== undefined ? { collapseId: rendered.collapseId } : {}),
      };
    case 'sms':
      return { channel: rendered.channel, body: rendered.body };
    case 'email':
      return {
        channel: rendered.channel,
        subject: rendered.subject,
        text: rendered.text,
        ...(rendered.html !== undefined ? { html: rendered.html } : {}),
        ...(rendered.fromOverride !== undefined ? { fromOverride: rendered.fromOverride } : {}),
      };
    case 'in_app':
      return {
        channel: rendered.channel,
        title: rendered.title,
        body: rendered.body,
        data: { ...rendered.data },
      };
  }
}
