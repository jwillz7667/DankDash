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
import { UploadedImageKeysService } from './uploaded-image-keys.service.js';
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
    });
    expect(ticket.method).toBe('PUT');
    expect(ticket.expiresAt).toBe('2026-06-07T12:05:00.000Z');
    expect(() => {
      ticket.headers.extra = 'x';
    }).not.toThrow();
  });

  it('omits contentLength when the client does not declare it', async () => {
    const { store, images } = rig();
    await images.createUploadTicket(DISP, 'brand', { contentType: 'image/jpeg' });
    expect(store.presignCalls[0]).not.toHaveProperty('contentLength');
  });

  it('rejects a content type that slipped past the DTO enum', async () => {
    const { images } = rig();
    await expect(
      images.createUploadTicket(DISP, 'brand', {
        contentType: 'image/gif',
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
