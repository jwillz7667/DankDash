/**
 * UploadedImageKeysService: the mint and bind gate shared by the listing,
 * product and brand image surfaces (audit L-10, L-16), plus the three vendor
 * uploaders that delegate to it.
 */
import { ValidationError } from '@dankdash/types';
import { describe, expect, it } from 'vitest';
import { VendorProductUploadsService } from '../catalog/vendor/vendor-product-uploads.service.js';
import { VendorListingUploadsService } from '../listings/vendor/vendor-listing-uploads.service.js';
import { VendorSettingsUploadsService } from '../settings/vendor/vendor-settings-uploads.service.js';
import { MAX_IMAGE_BYTES, parseDispensaryImageKey } from './dispensary-image-keys.js';
import { InMemoryImageStore } from './in-memory-image-store.js';
import { UPLOAD_TICKET_TTL_SEC, UploadedImageKeysService } from './uploaded-image-keys.service.js';
import { ImageUploadRequestSchema } from '../listings/vendor/dto/image-upload.dto.js';
import type { ImageUploadRequest } from '../listings/vendor/dto/image-upload.dto.js';
import type { VendorContext } from '../listings/vendor/vendor-context.types.js';

const DISP = '01935f3d-0000-7000-8000-000000000010';
const OTHER = '01935f3d-0000-7000-8000-000000000020';
const OBJ = '019a1b2c-3d4e-7f00-8abc-0123456789ab';
const OBJ2 = '019a1b2c-3d4e-7f00-8abc-0123456789ac';
const CTX: VendorContext = {
  dispensaryId: DISP,
  userId: '01935f3d-0000-7000-8000-000000000001',
  staffRole: 'manager',
  staffMemberId: '01935f3d-0000-7000-8000-000000000050',
};

function rig(): { store: InMemoryImageStore; images: UploadedImageKeysService } {
  const store = new InMemoryImageStore();
  return { store, images: new UploadedImageKeysService(store.asR2Storage()) };
}

describe('UploadedImageKeysService.createUploadTicket', () => {
  it('mints a strict-shape key and signs the declared content length', async () => {
    const { store, images } = rig();
    const ticket = await images.createUploadTicket(DISP, 'listings', {
      contentType: 'image/png',
      contentLength: 1234,
    });
    expect(parseDispensaryImageKey(ticket.objectKey)).toMatchObject({
      dispensaryId: DISP,
      family: 'listings',
      extension: 'png',
    });
    expect(store.presignCalls[0]).toMatchObject({
      key: ticket.objectKey,
      contentType: 'image/png',
      contentLengthMax: MAX_IMAGE_BYTES,
      contentLength: 1234,
      expiresInSec: UPLOAD_TICKET_TTL_SEC,
    });
    expect(ticket.method).toBe('PUT');
    expect(ticket.expiresAt).toBe('2026-06-07T12:05:00.000Z');
    expect(() => {
      ticket.headers.extra = 'x';
    }).not.toThrow();
  });

  it('requires a declared content length within the ceiling (audit L-16)', () => {
    // Without a signed length a ticket could leave an unbounded object that is
    // never bound, so the request is refused before anything is signed.
    expect(ImageUploadRequestSchema.safeParse({ contentType: 'image/jpeg' }).success).toBe(false);
    expect(
      ImageUploadRequestSchema.safeParse({
        contentType: 'image/jpeg',
        contentLength: MAX_IMAGE_BYTES + 1,
      }).success,
    ).toBe(false);
    expect(
      ImageUploadRequestSchema.safeParse({ contentType: 'image/jpeg', contentLength: 1 }).success,
    ).toBe(true);
  });

  it('keeps the replay window short: the URL is only good for the ticket TTL', async () => {
    // Accepted limitation, pinned here: until it expires the presigned URL can
    // re-PUT the key, also after bind. Signing the exact length and type means
    // such a re-PUT can only store another image of the same size and type.
    const { store, images } = rig();
    await images.createUploadTicket(DISP, 'brand', { contentType: 'image/jpeg', contentLength: 9 });
    expect(UPLOAD_TICKET_TTL_SEC).toBeLessThanOrEqual(120);
    expect(store.presignCalls[0]).toMatchObject({
      contentType: 'image/jpeg',
      contentLength: 9,
      expiresInSec: UPLOAD_TICKET_TTL_SEC,
    });
  });

  it('rejects a content type that slipped past the DTO enum', async () => {
    const { images } = rig();
    await expect(
      images.createUploadTicket(DISP, 'brand', {
        contentType: 'image/gif',
        contentLength: 10,
      } as unknown as ImageUploadRequest),
    ).rejects.toBeInstanceOf(ValidationError);
  });
});

describe('UploadedImageKeysService.assertBindable', () => {
  const key = `dispensaries/${DISP}/listings/${OBJ}.jpg`;

  it('accepts an uploaded strict-shape key within the ceiling', async () => {
    const { store, images } = rig();
    store.put(key, MAX_IMAGE_BYTES, 'image/jpeg');
    await expect(
      images.assertBindable({
        dispensaryId: DISP,
        field: 'imageKeys',
        keys: [key],
        families: ['listings'],
      }),
    ).resolves.toBeUndefined();
  });

  it('rejects a foreign or malformed key without touching storage', async () => {
    const { store, images } = rig();
    const foreign = `dispensaries/${OTHER}/listings/${OBJ}.jpg`;
    const encoded = `dispensaries/${DISP}/listings/%2e%2e/%2e%2e/${OTHER}/listings/${OBJ}.jpg`;
    await expect(
      images.assertBindable({
        dispensaryId: DISP,
        field: 'imageKeys',
        keys: [foreign, encoded],
        families: ['listings'],
      }),
    ).rejects.toMatchObject({ details: { foreign: [foreign, encoded] } });
    expect(store.deleted).toEqual([]);
  });

  it('rejects a key in a family the surface does not allow', async () => {
    const { store, images } = rig();
    const productKey = `dispensaries/${DISP}/products/${OBJ}.jpg`;
    store.put(productKey, 10, 'image/jpeg');
    await expect(
      images.assertBindable({
        dispensaryId: DISP,
        field: 'imageKeys',
        keys: [productKey],
        families: ['listings'],
      }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it('rejects a key that was never uploaded', async () => {
    const { images } = rig();
    await expect(
      images.assertBindable({
        dispensaryId: DISP,
        field: 'imageKeys',
        keys: [key],
        families: ['listings'],
      }),
    ).rejects.toThrow(/never uploaded/u);
  });

  it('deletes and rejects an oversized upload', async () => {
    const { store, images } = rig();
    store.put(key, MAX_IMAGE_BYTES + 1, 'image/jpeg');
    await expect(
      images.assertBindable({
        dispensaryId: DISP,
        field: 'heroImageKey',
        keys: [key],
        families: ['listings'],
      }),
    ).rejects.toThrow(/heroImageKey references an image larger than/u);
    expect(store.deleted).toEqual([key]);
    expect(await store.headObject(key)).toBeNull();
  });

  it('deletes and rejects an object stored with a type its extension does not imply', async () => {
    const { store, images } = rig();
    store.put(key, 10, 'text/html');
    await expect(
      images.assertBindable({
        dispensaryId: DISP,
        field: 'imageKeys',
        keys: [key],
        families: ['listings'],
      }),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(store.deleted).toEqual([key]);
  });

  it('refuses but never deletes an older object, which another row may reference (L-10)', async () => {
    const { store, images } = rig();
    // A legacy upload from before Content-Type was signed, already bound to a
    // listing, re-used by the vendor on a second row.
    const longAgo = new Date(Date.now() - (UPLOAD_TICKET_TTL_SEC + 3600) * 1000);
    store.put(key, 10, 'application/octet-stream', longAgo);
    await expect(
      images.assertBindable({
        dispensaryId: DISP,
        field: 'imageKeys',
        keys: [key],
        families: ['listings'],
      }),
    ).rejects.toThrow(/not stored as image\/jpeg/u);
    expect(store.deleted).toEqual([]);
    expect(await store.headObject(key)).not.toBeNull();

    // No last-modified time reported: not provably fresh, so also kept.
    store.put(key, MAX_IMAGE_BYTES + 1, 'image/jpeg', null);
    await expect(
      images.assertBindable({
        dispensaryId: DISP,
        field: 'imageKeys',
        keys: [key],
        families: ['listings'],
      }),
    ).rejects.toThrow(/larger than/u);
    expect(store.deleted).toEqual([]);
  });

  it('still rejects when deleting the bad upload fails', async () => {
    const { store, images } = rig();
    store.put(key, MAX_IMAGE_BYTES + 1, 'image/jpeg');
    store.deleteObject = (): Promise<void> => Promise.reject(new ValidationError('boom'));
    await expect(
      images.assertBindable({
        dispensaryId: DISP,
        field: 'imageKeys',
        keys: [key],
        families: ['listings'],
      }),
    ).rejects.toThrow(/larger than/u);
  });

  it('skips keys already on the baseline row, including legacy shapes', async () => {
    const { store, images } = rig();
    const legacy = `dispensaries/${DISP}/hero.jpg`;
    const fresh = `dispensaries/${DISP}/listings/${OBJ2}.png`;
    store.put(fresh, 100, 'image/png');
    await expect(
      images.assertBindable({
        dispensaryId: DISP,
        field: 'imageKeys',
        keys: [legacy, fresh, fresh],
        families: ['listings'],
        baseline: [legacy],
      }),
    ).resolves.toBeUndefined();
  });
});

describe('vendor image uploaders', () => {
  it.each([
    ['listing', 'listings', (i: UploadedImageKeysService) => new VendorListingUploadsService(i)],
    ['product', 'products', (i: UploadedImageKeysService) => new VendorProductUploadsService(i)],
    ['brand', 'brand', (i: UploadedImageKeysService) => new VendorSettingsUploadsService(i)],
  ] as const)('the %s uploader mints keys in the %s family', async (_label, family, make) => {
    const { images } = rig();
    const res = await make(images).createUpload(CTX, {
      contentType: 'image/webp',
      contentLength: 2048,
    });
    expect(parseDispensaryImageKey(res.objectKey)).toMatchObject({
      dispensaryId: DISP,
      family,
      extension: 'webp',
    });
  });
});
