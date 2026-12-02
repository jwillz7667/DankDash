/**
 * Where driver GPS archives go (audit H-19).
 *
 * Archives hold weeks of every driver's trail, including where they start
 * and end their day. They must land in the private bucket
 * (`R2_PRIVATE_BUCKET_NAME`), never the public product-image bucket that is
 * served through `R2_PUBLIC_BASE_URL`.
 *
 * Fail closed: when the private bucket is not configured, or is the same
 * as the public one, archiving is refused. The lifecycle job then keeps
 * the partition (it only detaches and drops after a successful archive),
 * so data is retained, nothing is exposed, and every weekly run logs the
 * refusal until the configuration is fixed.
 */
import { ConfigError } from '@dankdash/types';
import { type ArchiveOutcome, type PartitionArchiver } from './partition-management.service.js';

export type ArchiveBucketResolution =
  | { readonly ok: true; readonly bucket: string }
  | { readonly ok: false; readonly reason: string };

export function resolveArchiveBucket(env: {
  readonly R2_BUCKET_NAME: string;
  readonly R2_PRIVATE_BUCKET_NAME?: string | undefined;
}): ArchiveBucketResolution {
  const privateBucket = env.R2_PRIVATE_BUCKET_NAME;
  if (privateBucket === undefined || privateBucket.length === 0) {
    return { ok: false, reason: 'R2_PRIVATE_BUCKET_NAME is not set' };
  }
  if (privateBucket === env.R2_BUCKET_NAME) {
    return {
      ok: false,
      reason: 'R2_PRIVATE_BUCKET_NAME must differ from the public R2_BUCKET_NAME',
    };
  }
  return { ok: true, bucket: privateBucket };
}

/** Archiver used when no private bucket is configured: always refuses. */
export class RefusingPartitionArchiver implements PartitionArchiver {
  constructor(private readonly reason: string) {}

  archive(input: { readonly partitionName: string }): Promise<ArchiveOutcome> {
    return Promise.reject(
      new ConfigError(
        'CONFIG_MISSING',
        `driver location archive refused for ${input.partitionName}: ${this.reason}`,
        { partitionName: input.partitionName },
      ),
    );
  }
}
