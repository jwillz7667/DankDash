import { describe, expect, it } from 'vitest';
import { DRIVER_DOCUMENT_MAX_BYTES, DriverDocumentsService } from './driver-documents.service.js';
import type { ApplicationDocumentKind } from './dto/index.js';
import type {
  ObjectHead,
  PresignUploadOptions,
  PresignedUpload,
  R2Storage,
} from '@dankdash/storage';

const USER_ID = '01935f3d-0000-7000-8000-0000000000a1';
const PREFIX = `drivers/${USER_ID}/documents`;
const NOW = new Date('2026-06-01T12:00:00.000Z');

class FakeStorage {
  public presignCalls: PresignUploadOptions[] = [];
  public objects = new Map<string, ObjectHead>();

  presignUpload = (opts: PresignUploadOptions): Promise<PresignedUpload> => {
    this.presignCalls.push(opts);
    return Promise.resolve({
      url: `https://r2.example/private/${opts.key}?X-Amz-Signature=x`,
      method: 'PUT',
      headers: { 'Content-Type': opts.contentType },
      expiresAt: new Date(NOW.getTime() + 300_000),
    });
  };

  headObject = (key: string): Promise<ObjectHead | null> =>
    Promise.resolve(this.objects.get(key) ?? null);
}

function rig(): { service: DriverDocumentsService; storage: FakeStorage } {
  const storage = new FakeStorage();
  return { service: new DriverDocumentsService(storage as unknown as R2Storage), storage };
}

function doc(
  kind: ApplicationDocumentKind,
  storageKey: string,
  mimeType = 'image/jpeg',
): { kind: ApplicationDocumentKind; storageKey: string; mimeType: string } {
  return { kind, storageKey, mimeType };
}

describe('DriverDocumentsService.presignUpload', () => {
  it('mints a key under the caller prefix + kind and signs the exact length into a private PUT', async () => {
    const { service, storage } = rig();

    const out = await service.presignUpload(
      USER_ID,
      { kind: 'insurance', contentType: 'application/pdf', contentLength: 4096 },
      NOW,
    );

    expect(out.key).toMatch(
      new RegExp(
        `^${PREFIX}/insurance/[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}\\.pdf$`,
      ),
    );
    expect(out.uploadUrl).toContain(out.key);
    expect(out.expiresAt).toBe('2026-06-01T12:05:00.000Z');
    expect(storage.presignCalls).toEqual([
      {
        key: out.key,
        contentType: 'application/pdf',
        contentLengthMax: DRIVER_DOCUMENT_MAX_BYTES,
        contentLength: 4096,
        expiresInSec: 300,
      },
    ]);
  });

  it('fails closed with 503 when no private bucket is configured', async () => {
    const service = new DriverDocumentsService(null);
    await expect(
      service.presignUpload(USER_ID, {
        kind: 'license',
        contentType: 'image/png',
        contentLength: 1,
      }),
    ).rejects.toMatchObject({ code: 'FEATURE_DISABLED', statusCode: 503 });
    await expect(service.verifyApplicationDocuments(USER_ID, [])).rejects.toMatchObject({
      code: 'FEATURE_DISABLED',
    });
  });
});

describe('DriverDocumentsService.verifyApplicationDocuments', () => {
  const license = `${PREFIX}/license/a.jpg`;
  const insurance = `${PREFIX}/insurance/b.pdf`;
  const registration = `${PREFIX}/registration/c.png`;

  function fullSet(): ReturnType<typeof doc>[] {
    return [
      doc('drivers_license', license),
      doc('vehicle_insurance', insurance, 'application/pdf'),
      doc('vehicle_registration', registration, 'image/png'),
    ];
  }

  function seedAll(storage: FakeStorage): void {
    storage.objects.set(license, {
      contentLength: 10,
      contentType: 'image/jpeg',
      lastModified: null,
    });
    storage.objects.set(insurance, {
      contentLength: 20,
      contentType: 'application/pdf',
      lastModified: null,
    });
    storage.objects.set(registration, {
      contentLength: 30,
      contentType: 'image/png',
      lastModified: null,
    });
  }

  /** The full set with the license entry replaced. */
  function withLicense(entry: ReturnType<typeof doc>): ReturnType<typeof doc>[] {
    return [entry, ...fullSet().slice(1)];
  }

  it('maps verified keys onto their columns', async () => {
    const { service, storage } = rig();
    seedAll(storage);

    await expect(service.verifyApplicationDocuments(USER_ID, fullSet())).resolves.toEqual({
      licenseDocKey: license,
      insuranceDocKey: insurance,
      registrationDocKey: registration,
    });
  });

  it.each<ApplicationDocumentKind>([
    'drivers_license',
    'vehicle_insurance',
    'vehicle_registration',
  ])(
    'rejects an application without a %s document (missing_kind) before any HEAD',
    async (missing) => {
      const { service, storage } = rig();
      seedAll(storage);
      let heads = 0;
      storage.headObject = (key: string): Promise<ObjectHead | null> => {
        heads += 1;
        return Promise.resolve(storage.objects.get(key) ?? null);
      };

      await expect(
        service.verifyApplicationDocuments(
          USER_ID,
          fullSet().filter((d) => d.kind !== missing),
        ),
      ).rejects.toMatchObject({
        code: 'DRIVER_DOCUMENT_INVALID',
        statusCode: 422,
        details: { kind: missing, reason: 'missing_kind' },
      });
      expect(heads).toBe(0);
    },
  );

  it.each<{
    name: string;
    docs: ReturnType<typeof doc>[];
    head?: ObjectHead;
    reason: string;
  }>([
    {
      name: 'another user prefix',
      docs: withLicense(doc('drivers_license', license.replace(USER_ID, 'someone-else'))),
      reason: 'foreign_key',
    },
    {
      name: 'a key filed under a different kind',
      docs: [
        doc('drivers_license', license),
        doc('vehicle_insurance', license),
        doc('vehicle_registration', registration, 'image/png'),
      ],
      reason: 'foreign_key',
    },
    {
      name: 'path traversal',
      docs: withLicense(doc('drivers_license', `${PREFIX}/license/../../x/y.jpg`)),
      reason: 'foreign_key',
    },
    {
      name: 'a local filename (the pre-upload client)',
      docs: withLicense(doc('drivers_license', 'IMG_0042.jpg')),
      reason: 'foreign_key',
    },
    { name: 'a missing object', docs: fullSet(), reason: 'not_uploaded' },
    {
      name: 'an oversize object',
      docs: fullSet(),
      head: {
        contentLength: DRIVER_DOCUMENT_MAX_BYTES + 1,
        contentType: 'image/jpeg',
        lastModified: null,
      },
      reason: 'size',
    },
    {
      name: 'a disallowed stored type',
      docs: withLicense(doc('drivers_license', license, 'text/html')),
      head: { contentLength: 5, contentType: 'text/html', lastModified: null },
      reason: 'content_type',
    },
    {
      name: 'a stored type that differs from the declared one',
      docs: withLicense(doc('drivers_license', license, 'image/png')),
      head: { contentLength: 5, contentType: 'image/jpeg', lastModified: null },
      reason: 'content_type',
    },
    {
      name: 'a duplicate kind',
      docs: [...fullSet(), doc('drivers_license', license)],
      head: { contentLength: 5, contentType: 'image/jpeg', lastModified: null },
      reason: 'duplicate_kind',
    },
  ])('rejects $name with DRIVER_DOCUMENT_INVALID ($reason)', async ({ docs, head, reason }) => {
    const { service, storage } = rig();
    seedAll(storage);
    storage.objects.delete(license);
    if (head !== undefined) storage.objects.set(license, head);

    await expect(service.verifyApplicationDocuments(USER_ID, docs)).rejects.toMatchObject({
      code: 'DRIVER_DOCUMENT_INVALID',
      statusCode: 422,
      details: { reason },
    });
  });
});
