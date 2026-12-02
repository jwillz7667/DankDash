import type { Socket } from 'socket.io-client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RealtimeTicketError } from './ticket.js';
import {
  RealtimeClient,
  type DriverLocation,
  type OrderStatusChange,
  type OrderSummary,
} from './client.js';

type AnyListener = (...args: unknown[]) => void;

interface HandshakeAuth {
  readonly token: string;
  readonly dispensaryId?: string;
}

interface ConnectOptions {
  readonly auth: (cb: (data: HandshakeAuth) => void) => void;
}

function resolveAuth(options: ConnectOptions | undefined): Promise<HandshakeAuth> {
  return new Promise((resolve) => {
    options?.auth(resolve);
  });
}

interface FakeSocket {
  readonly listeners: Map<string, Set<AnyListener>>;
  active: boolean;
  connectCalls: number;
  connect(): FakeSocket;
  emit(event: string, payload: unknown): void;
  emitConnect(): void;
  emitDisconnect(reason?: string): void;
  emitConnectError(): void;
  on(event: string, listener: AnyListener): FakeSocket;
  off(event: string, listener: AnyListener): FakeSocket;
  removeAllListeners(): FakeSocket;
  disconnect(): FakeSocket;
}

function createFakeSocket(): FakeSocket {
  const listeners = new Map<string, Set<AnyListener>>();

  const fakeSocket: FakeSocket = {
    listeners,
    active: true,
    connectCalls: 0,
    connect() {
      fakeSocket.connectCalls += 1;
      return fakeSocket;
    },
    emit(event, payload) {
      listeners.get(event)?.forEach((l) => {
        l(payload);
      });
    },
    emitConnect() {
      listeners.get('connect')?.forEach((l) => {
        l();
      });
    },
    emitDisconnect(reason = 'transport close') {
      listeners.get('disconnect')?.forEach((l) => {
        l(reason);
      });
    },
    emitConnectError() {
      listeners.get('connect_error')?.forEach((l) => {
        l(new Error('boom'));
      });
    },
    on(event, listener) {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(listener);
      return fakeSocket;
    },
    off(event, listener) {
      listeners.get(event)?.delete(listener);
      return fakeSocket;
    },
    removeAllListeners() {
      listeners.clear();
      return fakeSocket;
    },
    disconnect() {
      return fakeSocket;
    },
  };
  return fakeSocket;
}

interface CapturedFactoryCall {
  readonly url: string;
  readonly options: ConnectOptions;
}

function buildFactory(socket: FakeSocket): {
  readonly factory: (url: string, opts: ConnectOptions) => Socket;
  readonly calls: CapturedFactoryCall[];
} {
  const calls: CapturedFactoryCall[] = [];
  const factory = (url: string, opts: ConnectOptions): Socket => {
    calls.push({ url, options: opts });
    return socket as unknown as Socket;
  };
  return { factory, calls };
}

describe('RealtimeClient', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('connects to the /vendor namespace with a freshly fetched ticket in auth', async () => {
    const fake = createFakeSocket();
    const { factory, calls } = buildFactory(fake);
    const client = new RealtimeClient({
      url: 'wss://rt.test',
      getToken: async () => 'jwt-1',
      dispensaryId: 'd-1',
      socketFactory: factory as unknown as RealtimeClient['factory'],
    });

    client.connect();

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('wss://rt.test/vendor');
    const auth = await resolveAuth(calls[0]?.options);
    expect(auth).toEqual({ token: 'jwt-1', dispensaryId: 'd-1' });
  });

  it('fetches a new ticket for every handshake attempt (H-18 / M-3)', async () => {
    const fake = createFakeSocket();
    const { factory, calls } = buildFactory(fake);
    let n = 0;
    const getToken = vi.fn(async () => {
      n += 1;
      return `ticket-${String(n)}`;
    });
    const client = new RealtimeClient({
      url: 'wss://rt.test',
      getToken,
      socketFactory: factory as unknown as RealtimeClient['factory'],
    });
    client.connect();
    expect((await resolveAuth(calls[0]?.options)).token).toBe('ticket-1');
    // Socket.io invokes the auth function again on reconnect.
    expect((await resolveAuth(calls[0]?.options)).token).toBe('ticket-2');
    expect(getToken).toHaveBeenCalledTimes(2);
  });

  it('reconnects itself after a server-initiated disconnect', () => {
    vi.useFakeTimers();
    const fake = createFakeSocket();
    const { factory } = buildFactory(fake);
    const client = new RealtimeClient({
      url: 'wss://rt.test',
      getToken: async () => 'jwt-1',
      socketFactory: factory as unknown as RealtimeClient['factory'],
    });
    client.connect();
    fake.emitConnect();
    fake.emitDisconnect('io server disconnect');
    expect(client.getStatus()).toBe('disconnected');
    vi.advanceTimersByTime(500);
    expect(fake.connectCalls).toBe(1);
    expect(client.getStatus()).toBe('connecting');
  });

  it('retries a rejected handshake with backoff but stops once the session is gone', async () => {
    vi.useFakeTimers();
    const fake = createFakeSocket();
    const { factory, calls } = buildFactory(fake);
    const getToken = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new RealtimeTicketError(502))
      .mockRejectedValueOnce(new RealtimeTicketError(401));
    const client = new RealtimeClient({
      url: 'wss://rt.test',
      getToken,
      socketFactory: factory as unknown as RealtimeClient['factory'],
    });
    client.connect();

    // Transient ticket failure: empty token, server rejects, we retry.
    expect((await resolveAuth(calls[0]?.options)).token).toBe('');
    fake.active = false;
    fake.emitConnectError();
    vi.advanceTimersByTime(500);
    expect(fake.connectCalls).toBe(1);

    // 401 from the ticket route: no further reconnects.
    expect((await resolveAuth(calls[0]?.options)).token).toBe('');
    fake.emitConnectError();
    vi.advanceTimersByTime(60_000);
    expect(fake.connectCalls).toBe(1);
    expect(client.getStatus()).toBe('error');
  });

  it('is idempotent — calling connect twice opens at most one socket', () => {
    const fake = createFakeSocket();
    const { factory, calls } = buildFactory(fake);
    const client = new RealtimeClient({
      url: 'wss://rt.test',
      getToken: async () => 'jwt-1',
      socketFactory: factory as unknown as RealtimeClient['factory'],
    });
    client.connect();
    client.connect();
    expect(calls).toHaveLength(1);
  });

  it('reports status transitions to subscribers', () => {
    const fake = createFakeSocket();
    const { factory } = buildFactory(fake);
    const client = new RealtimeClient({
      url: 'wss://rt.test',
      getToken: async () => 'jwt-1',
      socketFactory: factory as unknown as RealtimeClient['factory'],
    });

    const observed: string[] = [];
    const unsub = client.onStatusChange((s) => observed.push(s));
    expect(observed).toEqual(['idle']);

    client.connect();
    expect(observed).toEqual(['idle', 'connecting']);

    fake.emitConnect();
    expect(observed).toEqual(['idle', 'connecting', 'connected']);

    fake.emitDisconnect();
    expect(observed).toEqual(['idle', 'connecting', 'connected', 'disconnected']);

    fake.emitConnectError();
    expect(observed).toEqual(['idle', 'connecting', 'connected', 'disconnected', 'error']);

    unsub();
    fake.emitDisconnect();
    expect(observed).toHaveLength(5);
  });

  it('does not re-notify subscribers on a duplicate status', () => {
    const fake = createFakeSocket();
    const { factory } = buildFactory(fake);
    const client = new RealtimeClient({
      url: 'wss://rt.test',
      getToken: async () => 'jwt-1',
      socketFactory: factory as unknown as RealtimeClient['factory'],
    });

    const observed: string[] = [];
    client.onStatusChange((s) => observed.push(s));
    client.connect();
    fake.emitConnect();
    fake.emitConnect();
    expect(observed.filter((s) => s === 'connected')).toHaveLength(1);
  });

  it('delivers typed event payloads to handlers', () => {
    const fake = createFakeSocket();
    const { factory } = buildFactory(fake);
    const client = new RealtimeClient({
      url: 'wss://rt.test',
      getToken: async () => 'jwt-1',
      socketFactory: factory as unknown as RealtimeClient['factory'],
    });

    client.connect();

    const created: OrderSummary[] = [];
    const status: OrderStatusChange[] = [];
    client.on('order:created', (p) => created.push(p));
    client.on('order:status_changed', (p) => status.push(p));

    const orderCreated: OrderSummary = {
      orderId: 'o-1',
      customerId: 'c-1',
      dispensaryId: 'd-1',
      shortCode: 'AAA-111',
      totalCents: 7500,
      status: 'placed',
      placedAt: '2026-05-19T12:00:00Z',
    };
    const orderStatus: OrderStatusChange = {
      orderId: 'o-1',
      customerId: 'c-1',
      dispensaryId: 'd-1',
      driverId: null,
      fromStatus: 'placed',
      toStatus: 'accepted',
      changedAt: '2026-05-19T12:01:00Z',
    };
    fake.emit('order:created', orderCreated);
    fake.emit('order:status_changed', orderStatus);

    expect(created).toEqual([orderCreated]);
    expect(status).toEqual([orderStatus]);
  });

  it('delivers driver:location payloads to handlers', () => {
    const fake = createFakeSocket();
    const { factory } = buildFactory(fake);
    const client = new RealtimeClient({
      url: 'wss://rt.test',
      getToken: async () => 'jwt-1',
      socketFactory: factory as unknown as RealtimeClient['factory'],
    });
    client.connect();

    const locations: DriverLocation[] = [];
    client.on('driver:location', (p) => locations.push(p));

    const tick: DriverLocation = {
      driverId: 'dr-1',
      orderId: 'o-1',
      customerId: 'c-1',
      dispensaryId: 'd-1',
      lat: 44.9778,
      lng: -93.265,
      accuracyMeters: 8,
      speedMps: 5,
      headingDeg: 90,
      recordedAt: '2026-05-19T12:02:00Z',
    };
    fake.emit('driver:location', tick);

    expect(locations).toEqual([tick]);
  });

  it('returns a disposer that detaches the handler', () => {
    const fake = createFakeSocket();
    const { factory } = buildFactory(fake);
    const client = new RealtimeClient({
      url: 'wss://rt.test',
      getToken: async () => 'jwt-1',
      socketFactory: factory as unknown as RealtimeClient['factory'],
    });
    client.connect();

    const calls: OrderSummary[] = [];
    const unsub = client.on('order:created', (p) => calls.push(p));

    const payload: OrderSummary = {
      orderId: 'o-1',
      customerId: 'c-1',
      dispensaryId: 'd-1',
      shortCode: 'AAA-111',
      totalCents: 7500,
      status: 'placed',
      placedAt: '2026-05-19T12:00:00Z',
    };
    fake.emit('order:created', payload);
    unsub();
    fake.emit('order:created', payload);

    expect(calls).toHaveLength(1);
  });

  it('rejects on() when called before connect()', () => {
    const fake = createFakeSocket();
    const { factory } = buildFactory(fake);
    const client = new RealtimeClient({
      url: 'wss://rt.test',
      getToken: async () => 'jwt-1',
      socketFactory: factory as unknown as RealtimeClient['factory'],
    });
    expect(() => client.on('order:created', vi.fn())).toThrow(/before connect/u);
  });

  it('disconnect() clears socket state and returns status to idle', () => {
    const fake = createFakeSocket();
    const { factory } = buildFactory(fake);
    const client = new RealtimeClient({
      url: 'wss://rt.test',
      getToken: async () => 'jwt-1',
      socketFactory: factory as unknown as RealtimeClient['factory'],
    });

    const observed: string[] = [];
    client.onStatusChange((s) => observed.push(s));
    client.connect();
    fake.emitConnect();
    client.disconnect();

    expect(client.getStatus()).toBe('idle');
    expect(observed[observed.length - 1]).toBe('idle');
  });

  it('omits dispensaryId from the handshake auth when not provided', async () => {
    const fake = createFakeSocket();
    const { factory, calls } = buildFactory(fake);
    const client = new RealtimeClient({
      url: 'wss://rt.test',
      getToken: async () => 'jwt-1',
      socketFactory: factory as unknown as RealtimeClient['factory'],
    });
    client.connect();
    expect((await resolveAuth(calls[0]?.options)).dispensaryId).toBeUndefined();
  });
});
