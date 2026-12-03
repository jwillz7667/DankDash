/**
 * Driver application over HTTP (audit 2026-12-02 H-21, L-3), against real
 * Postgres with the private bucket replaced by an in-memory fake:
 *
 *   - document-uploads mints a private-bucket PUT under the caller's
 *     prefix; the application persists only keys that exist there.
 *   - the applicant stays `customer`; only customers may apply.
 *   - admin activation promotes customer → driver, and the applicant's
 *     pre-promotion token gets 403 DRIVER_ROLE_CHANGED on driver routes.
 */
import { randomUUID } from 'node:crypto';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PRIVATE_R2_STORAGE } from '../../src/modules/storage/storage.module.js';
import { buildTestApp } from '../helpers/build-app.js';
import { SEED_IDS, bearer, getPool, resetRateLimit, seedFixtures, signTokenFor } from './setup.js';
import type { ObjectHead, PresignUploadOptions, PresignedUpload } from '@dankdash/storage';

const APPLICANT = SEED_IDS.user.customer4;

class FakePrivateBucket {
  public readonly objects = new Map<string, ObjectHead>();
  public readonly presigned: PresignUploadOptions[] = [];

  presignUpload = (opts: PresignUploadOptions): Promise<PresignedUpload> => {
    this.presigned.push(opts);
    return Promise.resolve({
      url: `https://private.r2.test/${opts.key}?X-Amz-Signature=fake`,
      method: 'PUT',
      headers: { 'Content-Type': opts.contentType },
      expiresAt: new Date(Date.now() + 300_000),
    });
  };

  headObject = (key: string): Promise<ObjectHead | null> =>
    Promise.resolve(this.objects.get(key) ?? null);
}

interface UploadBody {
  readonly uploadUrl: string;
  readonly key: string;
  readonly expiresAt: string;
}

describe('driver application (H-21 documents, L-3 roles)', () => {
  const bucket = new FakePrivateBucket();
  let app: NestFastifyApplication;
  let customerToken: string;

  beforeAll(async () => {
    app = await buildTestApp({ overrides: [{ token: PRIVATE_R2_STORAGE, value: bucket }] });
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    resetRateLimit(app);
    await seedFixtures();
    bucket.objects.clear();
    customerToken = signTokenFor(app, { userId: APPLICANT, role: 'customer' });
  });

  async function upload(kind: string, contentType: string, size: number): Promise<string> {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/driver/applications/document-uploads',
      headers: { ...bearer(customerToken), 'content-type': 'application/json' },
      payload: { kind, contentType, contentLength: size },
    });
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json<UploadBody>();
    expect(body.key.startsWith(`drivers/${APPLICANT}/documents/${kind}/`)).toBe(true);
    // Simulate the phone's PUT landing in the private bucket.
    bucket.objects.set(body.key, { contentLength: size, contentType, lastModified: null });
    return body.key;
  }

  function applicationBody(documents: unknown[]): Record<string, unknown> {
    return {
      vehicleMake: 'Toyota',
      vehicleModel: 'Prius',
      vehicleYear: 2022,
      vehiclePlate: 'MN-APP-1',
      vehicleColor: 'Grey',
      licenseNumber: 'D123-4567-8901',
      documents,
    };
  }

  it('persists verified private keys, keeps the role, and promotes only on activation', async () => {
    const license = await upload('license', 'image/jpeg', 2048);
    const insurance = await upload('insurance', 'application/pdf', 4096);
    const registration = await upload('registration', 'image/png', 1024);
    expect(bucket.presigned.map((p) => p.contentLength)).toEqual([2048, 4096, 1024]);

    const applied = await app.inject({
      method: 'POST',
      url: '/v1/driver/applications',
      headers: { ...bearer(customerToken), 'content-type': 'application/json' },
      payload: applicationBody([
        { kind: 'drivers_license', storageKey: license, mimeType: 'image/jpeg', sizeBytes: 2048 },
        {
          kind: 'vehicle_insurance',
          storageKey: insurance,
          mimeType: 'application/pdf',
          sizeBytes: 4096,
        },
        {
          kind: 'vehicle_registration',
          storageKey: registration,
          mimeType: 'image/png',
          sizeBytes: 1024,
        },
      ]),
    });
    expect(applied.statusCode, applied.body).toBe(201);
    const applicationId = applied.json<{ applicationId: string }>().applicationId;

    const [row] = await getPool().sql.unsafe<
      { license_doc_key: string; insurance_doc_key: string; registration_doc_key: string }[]
    >(
      `SELECT license_doc_key, insurance_doc_key, registration_doc_key
         FROM drivers WHERE id = $1::uuid`,
      [applicationId],
    );
    expect(row).toEqual({
      license_doc_key: license,
      insurance_doc_key: insurance,
      registration_doc_key: registration,
    });
    expect(await roleOf(APPLICANT)).toBe('customer');

    // Activation by an admin promotes the applicant.
    const adminToken = signTokenFor(app, { userId: randomUUID(), role: 'admin' });
    const activated = await app.inject({
      method: 'PATCH',
      url: `/v1/admin/drivers/${applicationId}`,
      headers: { ...bearer(adminToken), 'content-type': 'application/json' },
      payload: { backgroundCheckPassedAt: '2026-01-02', insuranceExpiresAt: '2099-01-01' },
    });
    expect(activated.statusCode, activated.body).toBe(200);
    expect(await roleOf(APPLICANT)).toBe('driver');

    // The applicant's old customer token is stale: a typed 403 tells the
    // client to refresh instead of a dead-end FORBIDDEN.
    const shift = await app.inject({
      method: 'POST',
      url: '/v1/driver/shift/start',
      headers: { ...bearer(customerToken), 'content-type': 'application/json' },
      payload: { startingLocation: { type: 'Point', coordinates: [-93.265, 44.978] } },
    });
    expect(shift.statusCode, shift.body).toBe(403);
    expect(shift.json<{ error: { code: string } }>().error.code).toBe('DRIVER_ROLE_CHANGED');
  });

  it('rejects an application naming a key that was never uploaded', async () => {
    const insurance = await upload('insurance', 'application/pdf', 4096);
    const registration = await upload('registration', 'image/png', 1024);
    const res = await app.inject({
      method: 'POST',
      url: '/v1/driver/applications',
      headers: { ...bearer(customerToken), 'content-type': 'application/json' },
      payload: applicationBody([
        {
          kind: 'drivers_license',
          storageKey: `drivers/${APPLICANT}/documents/license/never-uploaded.jpg`,
          mimeType: 'image/jpeg',
          sizeBytes: 10,
        },
        {
          kind: 'vehicle_insurance',
          storageKey: insurance,
          mimeType: 'application/pdf',
          sizeBytes: 4096,
        },
        {
          kind: 'vehicle_registration',
          storageKey: registration,
          mimeType: 'image/png',
          sizeBytes: 1024,
        },
      ]),
    });
    expect(res.statusCode, res.body).toBe(422);
    expect(
      res.json<{ error: { code: string; details: { reason: string } } }>().error,
    ).toMatchObject({ code: 'DRIVER_DOCUMENT_INVALID', details: { reason: 'not_uploaded' } });
    const rows = await getPool().sql.unsafe(`SELECT 1 FROM drivers WHERE user_id = $1::uuid`, [
      APPLICANT,
    ]);
    expect(rows).toHaveLength(0);
  });

  it('rejects an application missing one of the three documents', async () => {
    const license = await upload('license', 'image/jpeg', 2048);
    const insurance = await upload('insurance', 'application/pdf', 4096);
    const res = await app.inject({
      method: 'POST',
      url: '/v1/driver/applications',
      headers: { ...bearer(customerToken), 'content-type': 'application/json' },
      payload: applicationBody([
        { kind: 'drivers_license', storageKey: license, mimeType: 'image/jpeg', sizeBytes: 2048 },
        {
          kind: 'vehicle_insurance',
          storageKey: insurance,
          mimeType: 'application/pdf',
          sizeBytes: 4096,
        },
      ]),
    });
    expect(res.statusCode, res.body).toBe(422);
    expect(
      res.json<{ error: { code: string; details: { kind: string; reason: string } } }>().error,
    ).toMatchObject({
      code: 'DRIVER_DOCUMENT_INVALID',
      details: { kind: 'vehicle_registration', reason: 'missing_kind' },
    });
    const rows = await getPool().sql.unsafe(`SELECT 1 FROM drivers WHERE user_id = $1::uuid`, [
      APPLICANT,
    ]);
    expect(rows).toHaveLength(0);
  });

  it('refuses applications from staff accounts and leaves their role alone', async () => {
    const ownerToken = signTokenFor(app, { userId: SEED_IDS.user.mplsOwner, role: 'owner' });
    const res = await app.inject({
      method: 'POST',
      url: '/v1/driver/applications/document-uploads',
      headers: { ...bearer(ownerToken), 'content-type': 'application/json' },
      payload: { kind: 'license', contentType: 'image/jpeg', contentLength: 10 },
    });
    expect(res.statusCode, res.body).toBe(403);
    expect(res.json<{ error: { code: string } }>().error.code).toBe('DRIVER_APPLICATION_FORBIDDEN');
    expect(await roleOf(SEED_IDS.user.mplsOwner)).toBe('owner');
  });

  it('caps uploads at 10 MiB at the boundary', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/driver/applications/document-uploads',
      headers: { ...bearer(customerToken), 'content-type': 'application/json' },
      payload: { kind: 'license', contentType: 'image/jpeg', contentLength: 10 * 1024 * 1024 + 1 },
    });
    expect(res.statusCode).toBe(422);
  });
});

async function roleOf(userId: string): Promise<string> {
  const rows = await getPool().sql.unsafe<{ role: string }[]>(
    `SELECT role FROM users WHERE id = $1::uuid`,
    [userId],
  );
  return rows[0]!.role;
}
