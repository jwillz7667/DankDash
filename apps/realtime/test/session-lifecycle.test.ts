/**
 * Socket session lifecycle (audit 2026-12-02 M-6, H-15; contracts doc
 * socket tickets): revoked sessions cannot connect, privileged roles need an
 * otp token, socket tickets are accepted, sockets drop at token expiry, and
 * the control channel evicts revoked sessions and removed staff.
 */
import { publishRealtimeControl } from '@dankdash/realtime-events';
import { uuidv7 } from 'uuidv7';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestHarness, type TestHarness } from './harness.js';
import type { Socket as ClientSocket } from 'socket.io-client';

function waitForDisconnect(socket: ClientSocket, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!socket.connected) {
      resolve('already');
      return;
    }
    const timer = setTimeout(() => {
      reject(new TypeError(`socket still connected after ${String(timeoutMs)}ms`));
    }, timeoutMs);
    socket.once('disconnect', (reason) => {
      clearTimeout(timer);
      resolve(reason);
    });
  });
}

async function connectError(p: Promise<ClientSocket>): Promise<unknown> {
  try {
    await p;
    return null;
  } catch (err) {
    return (err as { data?: unknown }).data;
  }
}

describe('realtime session lifecycle', () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await createTestHarness();
  });

  afterEach(async () => {
    await harness.close();
  });

  it('refuses a revoked session at connect time', async () => {
    const sid = uuidv7();
    harness.membership.revokeSession(sid);
    const token = harness.signToken({ sub: uuidv7(), role: 'customer', sid });
    expect(await connectError(harness.connect('/customer', { token }))).toEqual({
      code: 'TOKEN_REVOKED',
    });
  });

  it('refuses a privileged role without otp on every namespace (H-15)', async () => {
    const userId = uuidv7();
    harness.membership.addStaff(userId, uuidv7());
    const pwdOnly = harness.signToken({ sub: userId, role: 'owner', amr: ['pwd'] });
    expect(await connectError(harness.connect('/vendor', { token: pwdOnly }))).toEqual({
      code: 'MFA_ENROLLMENT_REQUIRED',
    });
    const legacy = harness.signToken({ sub: uuidv7(), role: 'admin', amr: [] });
    expect(await connectError(harness.connect('/customer', { token: legacy }))).toEqual({
      code: 'MFA_ENROLLMENT_REQUIRED',
    });
    // Budtenders are not privileged.
    const budUser = uuidv7();
    harness.membership.addStaff(budUser, uuidv7());
    const bud = harness.signToken({ sub: budUser, role: 'budtender', amr: ['pwd'] });
    expect((await harness.connect('/vendor', { token: bud })).connected).toBe(true);
  });

  it('accepts a socket ticket and refuses one without aexp', async () => {
    const userId = uuidv7();
    harness.membership.addStaff(userId, uuidv7());
    const ticket = harness.signToken({
      sub: userId,
      role: 'manager',
      audience: 'dankdash.socket',
      ttlSeconds: 60,
      extraClaims: { aexp: Math.floor(Date.now() / 1000) + 900 },
    });
    expect((await harness.connect('/vendor', { token: ticket })).connected).toBe(true);
    const bare = harness.signToken({
      sub: userId,
      role: 'manager',
      audience: 'dankdash.socket',
      ttlSeconds: 60,
    });
    expect(await connectError(harness.connect('/vendor', { token: bare }))).toEqual({
      code: 'TOKEN_INVALID',
    });
  });

  it('disconnects a socket when its token expires', async () => {
    const token = harness.signToken({ sub: uuidv7(), role: 'customer', ttlSeconds: 1 });
    const socket = await harness.connect('/customer', { token });
    expect(socket.connected).toBe(true);
    await waitForDisconnect(socket, 4_000);
    expect(socket.connected).toBe(false);
  });

  it('disconnects a ticket socket when the backing access token expires (aexp)', async () => {
    const ticket = harness.signToken({
      sub: uuidv7(),
      role: 'customer',
      audience: 'dankdash.socket',
      ttlSeconds: 60,
      extraClaims: { aexp: Math.floor(Date.now() / 1000) + 1 },
    });
    const socket = await harness.connect('/customer', { token: ticket });
    await waitForDisconnect(socket, 4_000);
    expect(socket.connected).toBe(false);
  });

  it('evicts every socket of a revoked session via the control channel', async () => {
    const sid = uuidv7();
    const other = uuidv7();
    const userId = uuidv7();
    const a = await harness.connect('/customer', {
      token: harness.signToken({ sub: userId, role: 'customer', sid }),
    });
    const b = await harness.connect('/customer', {
      token: harness.signToken({ sub: userId, role: 'customer', sid: other }),
    });
    await publishRealtimeControl(harness.publisher, { type: 'session_revoked', sessionIds: [sid] });
    await waitForDisconnect(a, 3_000);
    expect(a.connected).toBe(false);
    expect(b.connected).toBe(true);
  });

  it('evicts a removed staff member from that dispensary only', async () => {
    const userId = uuidv7();
    const storeA = uuidv7();
    const storeB = uuidv7();
    harness.membership.addStaff(userId, storeA);
    harness.membership.addStaff(userId, storeB);
    const token = harness.signToken({ sub: userId, role: 'manager' });
    const onA = await harness.connect('/vendor', { token, extraAuth: { dispensaryId: storeA } });
    const onB = await harness.connect('/vendor', { token, extraAuth: { dispensaryId: storeB } });

    harness.membership.removeStaff(userId, storeA);
    await publishRealtimeControl(harness.publisher, {
      type: 'staff_removed',
      dispensaryId: storeA,
      userId,
    });
    await waitForDisconnect(onA, 3_000);
    expect(onA.connected).toBe(false);
    expect(onB.connected).toBe(true);
    // Reconnecting to the removed store is refused.
    expect(
      await connectError(
        harness.connect('/vendor', { token, extraAuth: { dispensaryId: storeA } }),
      ),
    ).toEqual({ code: 'FORBIDDEN' });
  });
});
