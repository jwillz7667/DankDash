import { ConfigError } from '@dankdash/types';
import { describe, expect, it } from 'vitest';
import { RefusingPartitionArchiver, resolveArchiveBucket } from './archive-target.js';

describe('resolveArchiveBucket (audit H-19)', () => {
  it('uses the private bucket', () => {
    expect(
      resolveArchiveBucket({ R2_BUCKET_NAME: 'public', R2_PRIVATE_BUCKET_NAME: 'private' }),
    ).toEqual({ ok: true, bucket: 'private' });
  });

  it('refuses when the private bucket is missing or is the public one', () => {
    expect(resolveArchiveBucket({ R2_BUCKET_NAME: 'public' }).ok).toBe(false);
    expect(resolveArchiveBucket({ R2_BUCKET_NAME: 'public', R2_PRIVATE_BUCKET_NAME: '' }).ok).toBe(
      false,
    );
    expect(
      resolveArchiveBucket({ R2_BUCKET_NAME: 'same', R2_PRIVATE_BUCKET_NAME: 'same' }),
    ).toMatchObject({ ok: false, reason: expect.stringMatching(/must differ/) as unknown });
  });
});

describe('RefusingPartitionArchiver', () => {
  it('rejects every archive so the lifecycle job retains the partition', async () => {
    const archiver = new RefusingPartitionArchiver('R2_PRIVATE_BUCKET_NAME is not set');
    await expect(
      archiver.archive({ partitionName: 'driver_location_history_2026w01' }),
    ).rejects.toBeInstanceOf(ConfigError);
  });
});
