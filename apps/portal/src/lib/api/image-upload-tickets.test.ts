/**
 * The brand and product image-upload ticket requests must carry the exact
 * `contentLength` the browser will PUT: the API's request schema is strict
 * and requires it (audit L-16), so a ticket request without it is a 422 and
 * no upload ever happens. The listing variant is covered in
 * `vendor-listings.test.ts`.
 */
import { describe, expect, it, vi } from 'vitest';
import { ImageContentLengthSchema } from '../actions/schemas.js';
import { ApiClient } from './client.js';
import { MAX_UPLOADABLE_IMAGE_BYTES, type ImageUploadTicket } from './image-uploads.js';
import { requestProductImageUpload } from './vendor-products.js';
import { requestBrandImageUpload } from './vendor-settings.js';

const DISPENSARY_ID = '01935f3d-0000-7000-8000-0000000000d1';

const TICKET: ImageUploadTicket = {
  uploadUrl: 'https://account.r2.cloudflarestorage.com/dankdash?X-Amz-Signature=abc',
  method: 'PUT',
  headers: { 'Content-Type': 'image/png', 'Content-Length': '4096' },
  objectKey: `dispensaries/${DISPENSARY_ID}/brand/abc.png`,
  expiresAt: '2026-06-07T12:05:00.000Z',
};

interface Captured {
  readonly url: string;
  readonly method: string;
  readonly body: unknown;
}

function newClient(): { client: ApiClient; captured: Captured[] } {
  const captured: Captured[] = [];
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = init?.body;
    captured.push({
      url: typeof input === 'string' ? input : input.toString(),
      method: init?.method ?? 'GET',
      body: typeof raw === 'string' ? (JSON.parse(raw) as unknown) : null,
    });
    return new Response(JSON.stringify(TICKET), {
      status: 201,
      headers: { 'Content-Type': 'application/json' },
    });
  });
  const client = new ApiClient({
    baseUrl: 'https://api.test',
    accessToken: 'access-1',
    dispensaryId: DISPENSARY_ID,
    fetchImpl,
  });
  return { client, captured };
}

describe('image upload ticket requests', () => {
  it('requestBrandImageUpload sends contentType and contentLength', async () => {
    const { client, captured } = newClient();

    await expect(requestBrandImageUpload(client, 'image/png', 4096)).resolves.toEqual(TICKET);

    expect(captured).toEqual([
      {
        url: 'https://api.test/v1/vendor/settings/image-uploads',
        method: 'POST',
        body: { contentType: 'image/png', contentLength: 4096 },
      },
    ]);
  });

  it('requestProductImageUpload sends contentType and contentLength', async () => {
    const { client, captured } = newClient();

    await expect(requestProductImageUpload(client, 'image/webp', 1)).resolves.toEqual(TICKET);

    expect(captured).toEqual([
      {
        url: 'https://api.test/v1/vendor/products/image-uploads',
        method: 'POST',
        body: { contentType: 'image/webp', contentLength: 1 },
      },
    ]);
  });
});

describe('ImageContentLengthSchema', () => {
  it('accepts 1 byte through the API maximum', () => {
    expect(ImageContentLengthSchema.safeParse(1).success).toBe(true);
    expect(ImageContentLengthSchema.safeParse(MAX_UPLOADABLE_IMAGE_BYTES).success).toBe(true);
  });

  it('rejects empty, oversized and fractional lengths', () => {
    expect(ImageContentLengthSchema.safeParse(0).success).toBe(false);
    expect(ImageContentLengthSchema.safeParse(MAX_UPLOADABLE_IMAGE_BYTES + 1).success).toBe(false);
    expect(ImageContentLengthSchema.safeParse(10.5).success).toBe(false);
  });
});
