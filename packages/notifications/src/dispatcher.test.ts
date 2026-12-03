/**
 * Package-level tests for the shared NotificationDispatcher (used by the
 * API and the workers). Focus: the dedupe reserve/commit/release cycle and
 * redacted persistence from audit M-25, per-device token retirement from
 * audit L-18, and every channel branch.
 */
import { describe, expect, it } from 'vitest';
import {
  NotificationDispatcher,
  serializeRendered,
  type NotificationDedupeStore,
  type NotificationDispatcherDeps,
} from './dispatcher.js';
import { type NotificationPreferenceState } from './preferences.js';
import { type NotificationProvider } from './providers/provider.js';
import type { ProviderSendResult, Recipient, RenderedNotification } from './types.js';

class MemoryDedupe implements NotificationDedupeStore {
  readonly held = new Map<string, number>();
  readonly log: string[] = [];
  acquire(key: string, ttl: number): Promise<boolean> {
    this.log.push(`acquire:${String(ttl)}`);
    if (this.held.has(key)) return Promise.resolve(false);
    this.held.set(key, ttl);
    return Promise.resolve(true);
  }
  commit(key: string, ttl: number): Promise<void> {
    this.log.push(`commit:${String(ttl)}`);
    this.held.set(key, ttl);
    return Promise.resolve();
  }
  release(key: string): Promise<void> {
    this.log.push('release');
    this.held.delete(key);
    return Promise.resolve();
  }
}

class Provider implements NotificationProvider {
  readonly sent: Array<{ recipient: Recipient; rendered: RenderedNotification }> = [];
  constructor(
    public readonly channel: 'push' | 'sms' | 'email',
    private readonly results: ProviderSendResult[],
  ) {}
  send(recipient: Recipient, rendered: RenderedNotification): Promise<ProviderSendResult> {
    this.sent.push({ recipient, rendered });
    return Promise.resolve(this.results.shift() ?? { ok: true, providerRef: 'ref' });
  }
}

interface Rig {
  readonly dispatcher: NotificationDispatcher;
  readonly dedupe: MemoryDedupe;
  readonly rows: Array<{ id: string; payload: Record<string, unknown>; state: string }>;
  readonly retired: string[];
  readonly push: Provider;
  readonly email: Provider;
  readonly sms: Provider;
}

function rig(
  opts: {
    readonly user?: { email: string; phone: string | null } | null;
    readonly tokens?: readonly string[];
    readonly prefs?: NotificationPreferenceState | null;
    readonly push?: ProviderSendResult[];
    readonly email?: ProviderSendResult[];
    readonly omitSms?: boolean;
    readonly failCreate?: boolean;
    readonly defaultInFlight?: boolean;
  } = {},
): Rig {
  const dedupe = new MemoryDedupe();
  const rows: Rig['rows'] = [];
  const retired: string[] = [];
  const push = new Provider('push', opts.push ?? []);
  const email = new Provider('email', opts.email ?? []);
  const sms = new Provider('sms', []);
  const deps: NotificationDispatcherDeps = {
    config: {
      apnsBundleIdByAppVariant: { consumer: 'com.c', driver: 'com.d' },
      dedupeTtlSeconds: 86_400,
      ...(opts.defaultInFlight === true ? {} : { inFlightTtlSeconds: 120 }),
    },
    dedupe,
    notifications: {
      create: (input) => {
        if (opts.failCreate === true) return Promise.reject(new Error('db down'));
        const id = `n${String(rows.length + 1)}`;
        rows.push({ id, payload: input.payload, state: 'queued' });
        return Promise.resolve({ id });
      },
      markSent: (id) => {
        const row = rows.find((r) => r.id === id);
        if (row !== undefined) row.state = 'sent';
        return Promise.resolve();
      },
      markFailed: (id, error) => {
        const row = rows.find((r) => r.id === id);
        if (row !== undefined) row.state = `failed:${error}`;
        return Promise.resolve();
      },
    },
    notificationPreferences: { findByUserId: () => Promise.resolve(opts.prefs ?? null) },
    pushTokens: {
      listActiveForUser: () =>
        Promise.resolve((opts.tokens ?? ['tok-1']).map((apnsToken) => ({ apnsToken }))),
      deactivateByApnsToken: (token) => {
        retired.push(token);
        return Promise.resolve(token === 'gone' ? 0 : 1);
      },
    },
    users: {
      findById: () =>
        Promise.resolve(
          opts.user === undefined ? { email: 'a@example.com', phone: '+15550000000' } : opts.user,
        ),
    },
    logger: { debug: () => undefined, info: () => undefined, warn: () => undefined },
    pushProvider: push,
    emailProvider: email,
    ...(opts.omitSms === true ? {} : { smsProvider: sms }),
  };
  return { dispatcher: new NotificationDispatcher(deps), dedupe, rows, retired, push, email, sms };
}

const RESET = {
  userId: 'u1',
  templateKey: 'auth.password_reset' as const,
  payload: { code: 'SECRET-CODE-1', expiresInMinutes: 15 },
  appVariant: 'consumer' as const,
  idempotencyKey: 'r1',
};

describe('NotificationDispatcher dedupe lifecycle', () => {
  it('reserves for the in-flight window and commits after a delivery', async () => {
    const r = rig();
    await r.dispatcher.dispatch(RESET);
    expect(r.dedupe.log).toEqual(['acquire:120', 'commit:86400']);
    await expect(r.dispatcher.dispatch(RESET)).resolves.toEqual({
      skipped: true,
      reason: 'duplicate',
    });
  });

  it('defaults the in-flight reservation to five minutes', async () => {
    const r = rig({ defaultInFlight: true });
    await r.dispatcher.dispatch(RESET);
    expect(r.dedupe.log[0]).toBe('acquire:300');
  });

  it('releases when every channel failed, so the retry delivers', async () => {
    const r = rig({ email: [{ ok: false, error: 'down', retryable: true }] });
    await r.dispatcher.dispatch(RESET);
    expect(r.dedupe.log).toEqual(['acquire:120', 'release']);
    const retry = await r.dispatcher.dispatch(RESET);
    expect(retry.skipped).toBe(false);
    expect(r.email.sent).toHaveLength(2);
  });

  it('releases and rethrows on an infrastructure failure', async () => {
    const r = rig({ failCreate: true });
    await expect(r.dispatcher.dispatch(RESET)).rejects.toThrow('db down');
    expect(r.dedupe.held.size).toBe(0);
  });

  it('commits for a missing user so replays do not repeat the lookup', async () => {
    const r = rig({ user: null });
    await expect(r.dispatcher.dispatch(RESET)).resolves.toEqual({
      skipped: true,
      reason: 'user_not_found',
    });
    expect(r.dedupe.log).toEqual(['acquire:120', 'commit:86400']);
  });

  it('commits when every channel was suppressed by preferences', async () => {
    const r = rig({
      prefs: {
        orderUpdatesEnabled: false,
        promotionsEnabled: true,
        pushEnabled: true,
        smsEnabled: true,
        emailEnabled: true,
      },
    });
    const out = await r.dispatcher.dispatch({
      userId: 'u1',
      templateKey: 'order.prepping',
      payload: { orderId: 'o1', shortCode: 'S1', dispensaryName: 'D' },
      appVariant: 'consumer',
      idempotencyKey: 'o1:prepping:e1',
    });
    expect(out.skipped).toBe(false);
    expect(r.dedupe.log.at(-1)).toBe('commit:86400');
  });
});

describe('NotificationDispatcher persistence and channels', () => {
  it('persists a redacted rendering and sends the real one (audit M-25)', async () => {
    const r = rig();
    await r.dispatcher.dispatch(RESET);
    const sent = r.email.sent[0]?.rendered;
    expect(sent?.channel === 'email' && sent.text.includes('SECRET-CODE-1')).toBe(true);
    expect(JSON.stringify(r.rows[0]?.payload)).not.toContain('SECRET-CODE-1');
  });

  it('retires every dead token from a multi-device push, success or failure', async () => {
    const ok = rig({ push: [{ ok: true, providerRef: 'd1', retireApnsTokens: ['dead', 'gone'] }] });
    await ok.dispatcher.dispatch({
      userId: 'u1',
      templateKey: 'order.prepping',
      payload: { orderId: 'o1', shortCode: 'S1', dispensaryName: 'D' },
      appVariant: 'consumer',
      idempotencyKey: 'k1',
    });
    expect(ok.retired).toEqual(['dead', 'gone']);

    const bad = rig({
      push: [
        {
          ok: false,
          error: 'x',
          retryable: false,
          retireApnsToken: 'one',
          retireApnsTokens: ['one', 'two'],
        },
      ],
    });
    await bad.dispatcher.dispatch({
      userId: 'u1',
      templateKey: 'order.prepping',
      payload: { orderId: 'o1', shortCode: 'S1', dispensaryName: 'D' },
      appVariant: 'driver',
      idempotencyKey: 'k2',
    });
    expect(bad.retired).toEqual(['one', 'two']);
    const recipient = bad.push.sent[0]?.recipient;
    expect(recipient?.channel === 'push' ? recipient.bundleId : '').toBe('com.d');
  });

  it('sends each app variant under its own APNs topic (driver tokens never use the consumer topic)', async () => {
    const consumer = rig();
    await consumer.dispatcher.dispatch({
      userId: 'u1',
      templateKey: 'order.prepping',
      payload: { orderId: 'o1', shortCode: 'S1', dispensaryName: 'D' },
      appVariant: 'consumer',
      idempotencyKey: 'variant-c',
    });
    const driver = rig();
    await driver.dispatcher.dispatch({
      userId: 'u1',
      templateKey: 'order.prepping',
      payload: { orderId: 'o1', shortCode: 'S1', dispensaryName: 'D' },
      appVariant: 'driver',
      idempotencyKey: 'variant-d',
    });
    const topicOf = (r: ReturnType<typeof rig>): string | undefined => {
      const recipient = r.push.sent[0]?.recipient;
      return recipient?.channel === 'push' ? recipient.bundleId : undefined;
    };
    expect(topicOf(consumer)).toBe('com.c');
    expect(topicOf(driver)).toBe('com.d');
  });

  it('records missing recipients and missing providers as failed rows', async () => {
    const r = rig({ tokens: [], user: { email: 'a@example.com', phone: null }, omitSms: true });
    await r.dispatcher.dispatch({
      userId: 'u1',
      templateKey: 'order.picked_up',
      payload: { orderId: 'o1', shortCode: 'S1', driverFirstName: 'Al' },
      appVariant: 'consumer',
      idempotencyKey: 'k3',
    });
    expect(r.rows.map((row) => row.state)).toEqual([
      'failed:no recipient for channel push',
      'failed:no recipient for channel sms',
    ]);

    const noSms = rig({ omitSms: true });
    await noSms.dispatcher.dispatch({
      userId: 'u1',
      templateKey: 'order.picked_up',
      payload: { orderId: 'o1', shortCode: 'S1', driverFirstName: 'Al' },
      appVariant: 'consumer',
      idempotencyKey: 'k4',
    });
    expect(noSms.rows.map((row) => row.state)).toContain(
      'failed:provider unavailable for channel sms',
    );
  });

  it('marks in_app rows sent without a provider', async () => {
    const r = rig();
    await r.dispatcher.dispatch({
      userId: 'u1',
      templateKey: 'order.accepted',
      payload: { orderId: 'o1', shortCode: 'S1', dispensaryName: 'D' },
      appVariant: 'consumer',
      idempotencyKey: 'k5',
    });
    expect(r.rows.every((row) => row.state === 'sent')).toBe(true);
  });

  it('serializes every channel shape', () => {
    expect(serializeRendered({ channel: 'sms', body: 'b' })).toEqual({ channel: 'sms', body: 'b' });
    expect(
      serializeRendered({
        channel: 'email',
        subject: 's',
        text: 't',
        html: '<p/>',
        fromOverride: 'x@example.com',
      }),
    ).toEqual({
      channel: 'email',
      subject: 's',
      text: 't',
      html: '<p/>',
      fromOverride: 'x@example.com',
    });
    expect(
      serializeRendered({
        channel: 'push',
        title: 't',
        body: 'b',
        data: { a: '1' },
        contentAvailable: true,
        collapseId: 'c',
      }),
    ).toMatchObject({ collapseId: 'c' });
    expect(
      serializeRendered({
        channel: 'push',
        title: 't',
        body: 'b',
        data: {},
        contentAvailable: false,
      }),
    ).not.toHaveProperty('collapseId');
    expect(serializeRendered({ channel: 'in_app', title: 't', body: 'b', data: {} })).toEqual({
      channel: 'in_app',
      title: 't',
      body: 'b',
      data: {},
    });
  });
});
