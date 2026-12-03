/**
 * Unit tests for DataExportService: subject guard, read-only snapshot
 * transaction, and pagination completeness (orders > 1 page, favorites > 1
 * page). End-to-end field coverage lives in
 * test/integration/privacy.flow.test.ts.
 */
import { NotFoundError } from '@dankdash/types';
import { describe, expect, it } from 'vitest';
import { DataExportService, type DataExportScopedRepos } from './data-export.service.js';
import type { Database, Order, User } from '@dankdash/db';

const USER_ID = '01935f3d-0000-7000-8000-000000000001';
const AT = new Date('2026-05-01T00:00:00.000Z');

function user(overrides: Partial<User> = {}): User {
  return {
    id: USER_ID,
    email: 'jane@example.com',
    phone: null,
    passwordHash: 'argon2:hash',
    role: 'customer',
    status: 'active',
    firstName: 'Jane',
    lastName: 'Doe',
    dateOfBirth: '1990-01-01',
    kycVerifiedAt: AT,
    kycProvider: 'persona',
    kycProviderRef: 'inq_1',
    mfaEnabled: false,
    mfaSecretEnc: null,
    mfaPendingSecretEnc: null,
    mfaPendingExpiresAt: null,
    mfaLastUsedStep: null,
    lastLoginAt: null,
    createdAt: AT,
    updatedAt: AT,
    deletedAt: null,
    ...overrides,
  };
}

function order(i: number): Order {
  return {
    id: `00000000-0000-7000-8000-${String(i).padStart(12, '0')}`,
    shortCode: `C${String(i)}`,
    userId: USER_ID,
    dispensaryId: '00000000-0000-7000-8000-00000000d001',
    driverId: null,
    status: 'delivered',
    placedAt: new Date(AT.getTime() - i * 60_000),
    scheduledFor: null,
    deliveredAt: null,
    canceledAt: null,
    subtotalCents: 100,
    cannabisTaxCents: 0,
    salesTaxCents: 0,
    deliveryFeeCents: 0,
    driverTipCents: 0,
    discountCents: 0,
    totalCents: 100,
    promoCodeId: null,
    deliveryAddressSnapshot: {},
    customerRating: null,
    customerReview: null,
    dispensaryRating: null,
    driverRating: null,
    ratedAt: null,
  } as unknown as Order;
}

const OTHER_USER = '01935f3d-0000-7000-8000-000000000002';

interface DisputeFixture {
  readonly orderId: string;
  readonly openedByUserId: string;
  readonly description: string;
}

interface Rig {
  service: DataExportService;
  txOptions: unknown[];
  orderPages: number;
}

function rig(opts: {
  user: User | null;
  orderCount: number;
  favoriteCount: number;
  orderOverrides?: Partial<Order>;
  disputes?: readonly DisputeFixture[];
}): Rig {
  const allOrders = Array.from({ length: opts.orderCount }, (_, i) => ({
    ...order(i),
    ...opts.orderOverrides,
  }));
  const state: Rig = {
    service: undefined as unknown as DataExportService,
    txOptions: [],
    orderPages: 0,
  };
  const repos = {
    users: { findById: () => Promise.resolve(opts.user) },
    userAddresses: { listAllForUser: () => Promise.resolve([]) },
    userIdDocuments: { listForUser: () => Promise.resolve([]) },
    sessions: { listForUser: () => Promise.resolve([]) },
    paymentMethods: { listAllForUser: () => Promise.resolve([]) },
    paymentTransactions: { listForOrder: () => Promise.resolve([]) },
    orders: {
      listForUserCursored: (input: {
        limit: number;
        cursor: { placedAt: Date; id: string } | null;
      }): Promise<readonly Order[]> => {
        state.orderPages += 1;
        const start =
          input.cursor === null ? 0 : allOrders.findIndex((o) => o.id === input.cursor?.id) + 1;
        return Promise.resolve(allOrders.slice(start, start + input.limit + 1));
      },
    },
    orderItems: { listForOrder: () => Promise.resolve([]) },
    orderDisputes: {
      findByOrderId: (orderId: string) => {
        const d = opts.disputes?.find((x) => x.orderId === orderId);
        return Promise.resolve(
          d === undefined
            ? null
            : {
                id: '00000000-0000-7000-8000-0000000000d1',
                orderId,
                openedByUserId: d.openedByUserId,
                category: 'missing_item',
                description: d.description,
                status: 'open',
                resolutionNote: null,
                createdAt: AT,
                resolvedAt: null,
              },
        );
      },
    },
    ageVerifications: { listForUser: () => Promise.resolve([]) },
    favorites: {
      listForUser: (_: string, page: { limit: number; offset: number }) => {
        const total = opts.favoriteCount;
        const n = Math.max(0, Math.min(page.limit, total - page.offset));
        const rows = Array.from({ length: n }, () => ({
          favoritableType: 'dispensary',
          dispensaryId: '00000000-0000-7000-8000-00000000d001',
          productId: null,
          createdAt: AT,
        }));
        return Promise.resolve({ rows, total });
      },
    },
    pushTokens: { listAllForUser: () => Promise.resolve([]) },
    notificationPreferences: { findByUserId: () => Promise.resolve(null) },
    drivers: { findByUserId: () => Promise.resolve(null) },
    dispensaryStaff: { listActiveForUser: () => Promise.resolve([]) },
  } as unknown as DataExportScopedRepos;

  const db = {
    transaction: <T>(fn: (tx: unknown) => Promise<T>, options: unknown): Promise<T> => {
      state.txOptions.push(options);
      return fn({});
    },
  } as unknown as Database;

  state.service = new DataExportService(
    db,
    () => repos,
    () => AT,
  );
  return state;
}

describe('DataExportService.exportForUser', () => {
  it('pages through every order and favorite', async () => {
    const r = rig({ user: user(), orderCount: 250, favoriteCount: 450 });
    const out = await r.service.exportForUser(USER_ID);

    expect(out.orders).toHaveLength(250);
    expect(new Set(out.orders.map((o) => o.id)).size).toBe(250);
    expect(r.orderPages).toBe(3);
    expect(out.favorites).toHaveLength(450);
    expect(out.generatedAt).toBe(AT.toISOString());
    expect(out.profile.dateOfBirth).toBe('1990-01-01');
  });

  it('stops after one page when the user has exactly a page of orders', async () => {
    const r = rig({ user: user(), orderCount: 100, favoriteCount: 0 });
    const out = await r.service.exportForUser(USER_ID);
    expect(out.orders).toHaveLength(100);
    expect(r.orderPages).toBe(1);
  });

  it('reads inside a repeatable-read, read-only snapshot', async () => {
    const r = rig({ user: user(), orderCount: 0, favoriteCount: 0 });
    await r.service.exportForUser(USER_ID);
    expect(r.txOptions).toEqual([{ isolationLevel: 'repeatable read', accessMode: 'read only' }]);
  });

  it('exports ratings, review text and promo; omits rating for unrated orders', async () => {
    const unrated = await rig({
      user: user(),
      orderCount: 1,
      favoriteCount: 0,
    }).service.exportForUser(USER_ID);
    expect(unrated.orders[0]?.rating).toBeNull();
    expect(unrated.orders[0]?.promoCodeId).toBeNull();

    const promo = '00000000-0000-7000-8000-0000000000a1';
    const r = rig({
      user: user(),
      orderCount: 1,
      favoriteCount: 0,
      orderOverrides: {
        customerRating: 4,
        customerReview: 'Driver was great',
        dispensaryRating: 5,
        driverRating: 3,
        ratedAt: AT,
        promoCodeId: promo,
      },
    });
    const out = await r.service.exportForUser(USER_ID);
    expect(out.orders[0]?.rating).toEqual({
      overall: 4,
      review: 'Driver was great',
      dispensary: 5,
      driver: 3,
      ratedAt: AT.toISOString(),
    });
    expect(out.orders[0]?.promoCodeId).toBe(promo);
  });

  it('exports disputes the subject opened and not ones opened by someone else', async () => {
    const r = rig({
      user: user(),
      orderCount: 2,
      favoriteCount: 0,
      disputes: [
        { orderId: order(0).id, openedByUserId: USER_ID, description: 'Missing a pre-roll' },
        { orderId: order(1).id, openedByUserId: OTHER_USER, description: 'Staff note' },
      ],
    });
    const out = await r.service.exportForUser(USER_ID);
    const byId = new Map(out.orders.map((o) => [o.id, o]));
    expect(byId.get(order(0).id)?.dispute).toMatchObject({
      description: 'Missing a pre-roll',
      status: 'open',
    });
    expect(byId.get(order(1).id)?.dispute).toBeNull();
    expect(JSON.stringify(out)).not.toContain('Staff note');
  });

  it.each([
    ['missing', null],
    ['deleted', user({ deletedAt: AT })],
  ])('returns 404 for a %s user', async (_label, subject) => {
    const r = rig({ user: subject, orderCount: 0, favoriteCount: 0 });
    await expect(r.service.exportForUser(USER_ID)).rejects.toBeInstanceOf(NotFoundError);
  });
});
