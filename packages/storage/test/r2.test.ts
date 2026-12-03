import {
  DeleteObjectCommand,
  HeadObjectCommand,
  PutBucketCorsCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { Readable } from 'node:stream';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { ConfigError, ExternalServiceError, ValidationError } from '@dankdash/types';
import { mockClient, type AwsClientStub } from 'aws-sdk-client-mock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { R2Storage, type R2Config } from '../src/r2.js';

// Spy on the request presigner so individual tests can inject a one-shot
// rejection to exercise the catch blocks in `presignUpload` and
// `presignDownload` (both use `getSignedUrl` — R2 does not support presigned
// POST). `spy: true` preserves the real implementation, so every other test
// calls through to the genuine signer.
vi.mock('@aws-sdk/s3-request-presigner', { spy: true });

const baseConfig: R2Config = {
  accountId: '11112222333344445555666677778888',
  accessKeyId: 'AKIA-TEST-ACCESS-KEY',
  secretAccessKey: 'TEST/secret+access/KEY',
  bucket: 'dankdash-test',
};

const baseConfigWithPublic: R2Config = {
  ...baseConfig,
  publicBaseUrl: 'https://cdn.dankdash.example',
};

const R2_HOST = '11112222333344445555666677778888.r2.cloudflarestorage.com';

describe('R2Storage', () => {
  let s3Mock: AwsClientStub<S3Client>;

  beforeEach(() => {
    s3Mock = mockClient(S3Client);
  });

  afterEach(() => {
    s3Mock.restore();
  });

  describe('presignUpload', () => {
    it('returns a presigned PUT against the bucket endpoint with default 5-minute TTL', async () => {
      const storage = new R2Storage(baseConfig);
      const before = Date.now();
      const presigned = await storage.presignUpload({
        key: 'uploads/abc.jpg',
        contentType: 'image/jpeg',
        contentLengthMax: 5 * 1024 * 1024,
      });

      expect(presigned.method).toBe('PUT');
      expect(presigned.url).toMatch(/^https:\/\//);
      expect(presigned.url).toContain(R2_HOST);
      expect(presigned.url).toContain('dankdash-test');
      expect(presigned.url).toContain('uploads/abc.jpg');
      // Signed URL — carries the SigV4 query params, not a POST policy.
      expect(presigned.url).toContain('X-Amz-Signature=');
      expect(presigned.url).toContain('X-Amz-Expires=300');

      // The client must echo these headers verbatim on the PUT.
      expect(presigned.headers).toEqual({ 'Content-Type': 'image/jpeg' });

      const ttlMs = presigned.expiresAt.getTime() - before;
      expect(ttlMs).toBeGreaterThan(290_000);
      expect(ttlMs).toBeLessThan(310_000);
    });

    it('honors a custom expiresInSec', async () => {
      const storage = new R2Storage(baseConfig);
      const before = Date.now();
      const presigned = await storage.presignUpload({
        key: 'uploads/big.bin',
        contentType: 'application/octet-stream',
        contentLengthMax: 100 * 1024 * 1024,
        expiresInSec: 60,
      });
      expect(presigned.url).toContain('X-Amz-Expires=60');
      const ttlMs = presigned.expiresAt.getTime() - before;
      expect(ttlMs).toBeGreaterThan(50_000);
      expect(ttlMs).toBeLessThan(70_000);
    });

    it('signs the declared content-type into the request', async () => {
      const storage = new R2Storage(baseConfig);
      const presigned = await storage.presignUpload({
        key: 'uploads/policy.txt',
        contentType: 'text/plain',
        contentLengthMax: 1234,
      });
      // content-type is bound into the signature so the client cannot store a
      // different type than it declared; it is surfaced as a required header.
      expect(presigned.headers['Content-Type']).toBe('text/plain');
      const signed = new URL(presigned.url).searchParams.get('X-Amz-SignedHeaders');
      expect(signed?.split(';')).toEqual(['content-type', 'host']);
    });

    it('signs a declared exact content-length so R2 rejects any other body size', async () => {
      const storage = new R2Storage(baseConfig);
      const presigned = await storage.presignUpload({
        key: 'uploads/sized.jpg',
        contentType: 'image/jpeg',
        contentLengthMax: 5 * 1024 * 1024,
        contentLength: 1234,
      });
      const signed = new URL(presigned.url).searchParams.get('X-Amz-SignedHeaders');
      expect(signed?.split(';')).toEqual(['content-length', 'content-type', 'host']);
      // Browsers set Content-Length from the body; it is not an echo header.
      expect(presigned.headers).toEqual({ 'Content-Type': 'image/jpeg' });
    });

    it('does not hoist a precomputed body checksum into the presigned URL', async () => {
      const storage = new R2Storage(baseConfig);
      const presigned = await storage.presignUpload({
        key: 'uploads/crc.jpg',
        contentType: 'image/jpeg',
        contentLengthMax: 5 * 1024 * 1024,
        contentLength: 99,
      });
      // A CRC32 of the empty presign-time body would make R2 reject the real PUT.
      expect(presigned.url).not.toContain('x-amz-checksum');
    });

    it('rejects a declared contentLength above the ceiling or not a positive integer', async () => {
      const storage = new R2Storage(baseConfig);
      for (const contentLength of [5 * 1024 * 1024 + 1, 0, -5, 1.5]) {
        await expect(
          storage.presignUpload({
            key: 'uploads/huge.jpg',
            contentType: 'image/jpeg',
            contentLengthMax: 5 * 1024 * 1024,
            contentLength,
          }),
        ).rejects.toBeInstanceOf(ValidationError);
      }
    });

    it('signs an exact contentLength into the URL without echoing it as a header', async () => {
      const storage = new R2Storage(baseConfig);
      const presigned = await storage.presignUpload({
        key: 'drivers/u1/documents/license/a.jpg',
        contentType: 'image/jpeg',
        contentLengthMax: 10 * 1024 * 1024,
        contentLength: 123_456,
      });
      const signedHeaders = new URL(presigned.url).searchParams.get('X-Amz-SignedHeaders');
      expect(signedHeaders?.split(';')).toContain('content-length');
      // Clients set Content-Length from the body; only Content-Type is echoed.
      expect(presigned.headers).toEqual({ 'Content-Type': 'image/jpeg' });
    });

    it('leaves content-length unsigned when no exact length is given', async () => {
      const storage = new R2Storage(baseConfig);
      const presigned = await storage.presignUpload({
        key: 'uploads/abc.jpg',
        contentType: 'image/jpeg',
        contentLengthMax: 1024,
      });
      const signedHeaders = new URL(presigned.url).searchParams.get('X-Amz-SignedHeaders');
      expect(signedHeaders?.split(';')).not.toContain('content-length');
    });

    it.each([0, -1, 1.5, 2048])(
      'rejects contentLength %s outside (0, contentLengthMax]',
      async (n) => {
        const storage = new R2Storage(baseConfig);
        await expect(
          storage.presignUpload({
            key: 'uploads/abc.jpg',
            contentType: 'image/jpeg',
            contentLengthMax: 1024,
            contentLength: n,
          }),
        ).rejects.toBeInstanceOf(ValidationError);
      },
    );

    it('rejects an empty key with ValidationError', async () => {
      const storage = new R2Storage(baseConfig);
      await expect(
        storage.presignUpload({ key: '', contentType: 'image/jpeg', contentLengthMax: 1 }),
      ).rejects.toBeInstanceOf(ValidationError);
    });

    it('rejects a key with a leading slash', async () => {
      const storage = new R2Storage(baseConfig);
      await expect(
        storage.presignUpload({
          key: '/uploads/abc.jpg',
          contentType: 'image/jpeg',
          contentLengthMax: 1,
        }),
      ).rejects.toBeInstanceOf(ValidationError);
    });

    it('rejects non-positive contentLengthMax', async () => {
      const storage = new R2Storage(baseConfig);
      await expect(
        storage.presignUpload({
          key: 'uploads/abc.jpg',
          contentType: 'image/jpeg',
          contentLengthMax: 0,
        }),
      ).rejects.toBeInstanceOf(ValidationError);
      await expect(
        storage.presignUpload({
          key: 'uploads/abc.jpg',
          contentType: 'image/jpeg',
          contentLengthMax: -1,
        }),
      ).rejects.toBeInstanceOf(ValidationError);
    });

    it('wraps presigner failures in ExternalServiceError', async () => {
      vi.mocked(getSignedUrl).mockRejectedValueOnce(new Error('signer boom'));
      const storage = new R2Storage(baseConfig);
      try {
        await storage.presignUpload({
          key: 'uploads/abc.jpg',
          contentType: 'image/jpeg',
          contentLengthMax: 1024,
        });
        expect.fail('expected throw');
      } catch (err) {
        expect(err).toBeInstanceOf(ExternalServiceError);
        expect((err as ExternalServiceError).details).toMatchObject({
          service: 'cloudflare-r2',
          key: 'uploads/abc.jpg',
        });
      }
    });
  });

  describe('putBucketCors', () => {
    it('sends a PutBucketCors command allowing PUT/GET/HEAD from the given origins', async () => {
      s3Mock.on(PutBucketCorsCommand).resolves({});
      const storage = new R2Storage(baseConfig);

      await storage.putBucketCors(['https://dankdash.business', 'http://localhost:3000']);

      const calls = s3Mock.commandCalls(PutBucketCorsCommand);
      expect(calls).toHaveLength(1);
      const input = calls[0]?.args[0]?.input;
      expect(input?.Bucket).toBe('dankdash-test');
      const rule = input?.CORSConfiguration?.CORSRules?.[0];
      expect(rule?.AllowedOrigins).toEqual(['https://dankdash.business', 'http://localhost:3000']);
      expect(rule?.AllowedMethods).toEqual(['PUT', 'GET', 'HEAD']);
      expect(rule?.AllowedHeaders).toEqual(['*']);
    });

    it('rejects an empty origin list with ValidationError', async () => {
      const storage = new R2Storage(baseConfig);
      await expect(storage.putBucketCors([])).rejects.toBeInstanceOf(ValidationError);
    });

    it('wraps R2 failures in ExternalServiceError', async () => {
      s3Mock.on(PutBucketCorsCommand).rejects(new Error('r2 boom'));
      const storage = new R2Storage(baseConfig);
      await expect(storage.putBucketCors(['https://dankdash.business'])).rejects.toBeInstanceOf(
        ExternalServiceError,
      );
    });
  });

  describe('presignDownload', () => {
    it('returns a signed GET URL with the configured TTL', async () => {
      const storage = new R2Storage(baseConfig);
      const url = await storage.presignDownload('coas/abc.pdf');
      expect(url).toContain(R2_HOST);
      expect(url).toContain('dankdash-test');
      expect(url).toContain('coas/abc.pdf');
      expect(url).toContain('X-Amz-Signature=');
      expect(url).toContain('X-Amz-Expires=300');
    });

    it('honors a custom expiresInSec', async () => {
      const storage = new R2Storage(baseConfig);
      const url = await storage.presignDownload('coas/abc.pdf', 1800);
      expect(url).toContain('X-Amz-Expires=1800');
    });

    it('rejects an empty key with ValidationError', async () => {
      const storage = new R2Storage(baseConfig);
      await expect(storage.presignDownload('')).rejects.toBeInstanceOf(ValidationError);
    });

    it('wraps presigner failures in ExternalServiceError', async () => {
      vi.mocked(getSignedUrl).mockRejectedValueOnce(new Error('signer boom'));
      const storage = new R2Storage(baseConfig);
      try {
        await storage.presignDownload('coas/abc.pdf');
        expect.fail('expected throw');
      } catch (err) {
        expect(err).toBeInstanceOf(ExternalServiceError);
        expect((err as ExternalServiceError).details).toMatchObject({
          service: 'cloudflare-r2',
          key: 'coas/abc.pdf',
        });
      }
    });
  });

  describe('getPublicUrl', () => {
    it('concatenates publicBaseUrl and key with a single slash', () => {
      const storage = new R2Storage(baseConfigWithPublic);
      expect(storage.getPublicUrl('products/abc.jpg')).toBe(
        'https://cdn.dankdash.example/products/abc.jpg',
      );
    });

    it('strips a trailing slash from publicBaseUrl', () => {
      const storage = new R2Storage({
        ...baseConfig,
        publicBaseUrl: 'https://cdn.dankdash.example/',
      });
      expect(storage.getPublicUrl('products/abc.jpg')).toBe(
        'https://cdn.dankdash.example/products/abc.jpg',
      );
    });

    it('throws ConfigError(CONFIG_MISSING) when publicBaseUrl is not configured', () => {
      const storage = new R2Storage(baseConfig);
      try {
        storage.getPublicUrl('products/abc.jpg');
        expect.fail('expected throw');
      } catch (err) {
        expect(err).toBeInstanceOf(ConfigError);
        expect((err as ConfigError).code).toBe('CONFIG_MISSING');
        expect((err as ConfigError).details).toMatchObject({ bucket: 'dankdash-test' });
      }
    });

    it('rejects an empty key with ValidationError', () => {
      const storage = new R2Storage(baseConfigWithPublic);
      expect(() => storage.getPublicUrl('')).toThrow(ValidationError);
    });
  });

  describe('deleteObject', () => {
    it('issues a DeleteObjectCommand with bucket and key', async () => {
      s3Mock.on(DeleteObjectCommand).resolves({});
      const storage = new R2Storage(baseConfig);
      await storage.deleteObject('uploads/abc.jpg');
      const calls = s3Mock.commandCalls(DeleteObjectCommand);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.args[0].input).toEqual({
        Bucket: 'dankdash-test',
        Key: 'uploads/abc.jpg',
      });
    });

    it('wraps upstream errors in ExternalServiceError tagged with the service', async () => {
      s3Mock.on(DeleteObjectCommand).rejects(new Error('network down'));
      const storage = new R2Storage(baseConfig);
      try {
        await storage.deleteObject('uploads/abc.jpg');
        expect.fail('expected throw');
      } catch (err) {
        expect(err).toBeInstanceOf(ExternalServiceError);
        expect((err as ExternalServiceError).details).toMatchObject({
          service: 'cloudflare-r2',
          key: 'uploads/abc.jpg',
        });
      }
    });

    it('rejects an empty key with ValidationError', async () => {
      const storage = new R2Storage(baseConfig);
      await expect(storage.deleteObject('')).rejects.toBeInstanceOf(ValidationError);
    });
  });

  describe('headObject', () => {
    it('returns size and content type of a stored object', async () => {
      const lastModified = new Date('2026-12-01T10:00:00.000Z');
      s3Mock
        .on(HeadObjectCommand)
        .resolves({ ContentLength: 4321, ContentType: 'image/png', LastModified: lastModified });
      const storage = new R2Storage(baseConfig);
      await expect(storage.headObject('uploads/abc.png')).resolves.toEqual({
        contentLength: 4321,
        contentType: 'image/png',
        lastModified,
      });
    });

    it('reports a missing content type as null', async () => {
      s3Mock.on(HeadObjectCommand).resolves({ ContentLength: 10 });
      const storage = new R2Storage(baseConfig);
      await expect(storage.headObject('uploads/abc.png')).resolves.toEqual({
        contentLength: 10,
        contentType: null,
        lastModified: null,
      });
    });

    it('returns null for a missing object', async () => {
      s3Mock
        .on(HeadObjectCommand)
        .rejects(Object.assign(new Error('nf'), { name: 'NotFound', $metadata: {} }));
      const storage = new R2Storage(baseConfig);
      await expect(storage.headObject('uploads/missing.png')).resolves.toBeNull();
    });

    it('fails closed when HEAD returns no size', async () => {
      s3Mock.on(HeadObjectCommand).resolves({});
      const storage = new R2Storage(baseConfig);
      await expect(storage.headObject('uploads/abc.png')).rejects.toBeInstanceOf(
        ExternalServiceError,
      );
    });

    it('wraps other errors in ExternalServiceError', async () => {
      s3Mock.on(HeadObjectCommand).rejects(new Error('timeout'));
      const storage = new R2Storage(baseConfig);
      await expect(storage.headObject('uploads/abc.png')).rejects.toBeInstanceOf(
        ExternalServiceError,
      );
    });

    it('rejects an empty key with ValidationError', async () => {
      const storage = new R2Storage(baseConfig);
      await expect(storage.headObject('')).rejects.toBeInstanceOf(ValidationError);
    });
  });

  describe('objectExists', () => {
    it('returns true when HeadObject succeeds', async () => {
      s3Mock.on(HeadObjectCommand).resolves({ ContentLength: 1234 });
      const storage = new R2Storage(baseConfig);
      await expect(storage.objectExists('uploads/abc.jpg')).resolves.toBe(true);
    });

    it('returns false when the SDK throws an exception named NotFound', async () => {
      const notFound = Object.assign(new Error('not found'), {
        name: 'NotFound',
        $metadata: {},
      });
      s3Mock.on(HeadObjectCommand).rejects(notFound);
      const storage = new R2Storage(baseConfig);
      await expect(storage.objectExists('uploads/missing.jpg')).resolves.toBe(false);
    });

    it('returns false when the SDK throws with a 404 in $metadata', async () => {
      const fourOhFour = Object.assign(new Error('Not Found'), {
        name: 'S3ServiceException',
        $metadata: { httpStatusCode: 404 },
      });
      s3Mock.on(HeadObjectCommand).rejects(fourOhFour);
      const storage = new R2Storage(baseConfig);
      await expect(storage.objectExists('uploads/missing.jpg')).resolves.toBe(false);
    });

    it('wraps other errors in ExternalServiceError', async () => {
      s3Mock.on(HeadObjectCommand).rejects(new Error('timeout'));
      const storage = new R2Storage(baseConfig);
      try {
        await storage.objectExists('uploads/abc.jpg');
        expect.fail('expected throw');
      } catch (err) {
        expect(err).toBeInstanceOf(ExternalServiceError);
        expect((err as ExternalServiceError).details).toMatchObject({
          service: 'cloudflare-r2',
          key: 'uploads/abc.jpg',
        });
      }
    });

    it('rejects an empty key with ValidationError', async () => {
      const storage = new R2Storage(baseConfig);
      await expect(storage.objectExists('')).rejects.toBeInstanceOf(ValidationError);
    });
  });

  describe('putObject', () => {
    it('PUTs the body with its content type under the bucket', async () => {
      s3Mock.on(PutObjectCommand).resolves({});
      const storage = new R2Storage(baseConfig);
      await storage.putObject('archives/a.json', '{"a":1}', 'application/json');
      expect(s3Mock.commandCalls(PutObjectCommand)[0]?.args[0].input).toEqual({
        Bucket: 'dankdash-test',
        Key: 'archives/a.json',
        Body: '{"a":1}',
        ContentType: 'application/json',
      });
    });

    it('wraps a provider failure in ExternalServiceError with the key', async () => {
      s3Mock.on(PutObjectCommand).rejects(new Error('503'));
      const storage = new R2Storage(baseConfig);
      await expect(storage.putObject('archives/a.json', 'x')).rejects.toMatchObject({
        details: { key: 'archives/a.json' },
      });
      await expect(storage.putObject('archives/a.json', 'x')).rejects.toBeInstanceOf(
        ExternalServiceError,
      );
    });

    it('rejects an empty key before calling R2', async () => {
      const storage = new R2Storage(baseConfig);
      await expect(storage.putObject('', 'x')).rejects.toBeInstanceOf(ValidationError);
      expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(0);
    });
  });

  describe('putObjectStream', () => {
    it('drives a small stream to completion as a single PUT', async () => {
      s3Mock.on(PutObjectCommand).resolves({});
      const storage = new R2Storage(baseConfig);
      await storage.putObjectStream(
        'archives/p.parquet',
        Readable.from([Buffer.from('PAR1')]),
        'application/vnd.apache.parquet',
      );
      const input = s3Mock.commandCalls(PutObjectCommand)[0]?.args[0].input;
      expect(input).toMatchObject({
        Bucket: 'dankdash-test',
        Key: 'archives/p.parquet',
        ContentType: 'application/vnd.apache.parquet',
      });
    });

    it('wraps an upload failure in ExternalServiceError', async () => {
      s3Mock.on(PutObjectCommand).rejects(new Error('reset'));
      const storage = new R2Storage(baseConfig);
      await expect(
        storage.putObjectStream('archives/p.parquet', Readable.from([Buffer.from('x')])),
      ).rejects.toBeInstanceOf(ExternalServiceError);
    });
  });
});
