/**
 * Persist a batch of driver-location pings.
 *
 * One transaction per flush (`recordIngestBatch`, audit L-5):
 *
 *   1. History rows for every envelope, keyed by the stream entry id
 *      (`ingest_key`). A redelivered entry (XCLAIM recovery, a crash after
 *      commit but before XACK) hits the unique (ingest_key, recorded_at)
 *      index and is skipped instead of doubling the trail point.
 *
 *   2. One `drivers.current_location` update per *unique* driver, using
 *      the latest (largest recordedAt) point in the batch. The repo only
 *      moves the location forward in time, so a stale replay cannot
 *      overwrite a fresher fix. Coalescing in TS keeps a flapping client
 *      from generating N noisy UPDATEs per flush.
 *
 * History and current location commit together or not at all.
 *
 * Telemetry bounds (audit H-20): accuracy, speed and heading are re-checked
 * against the column precision here even though the realtime edge and the
 * stream schema already bound them. A value that would overflow a numeric
 * column is written as NULL rather than failing the INSERT for the whole
 * batch.
 */
import { type DriverLocationHistoryRepository } from '@dankdash/db';
import { boundLocationField, type LocationBoundedField } from '@dankdash/realtime-events';
import type { LocationIngestItem } from './types.js';

export interface LocationWriterDeps {
  readonly history: DriverLocationHistoryRepository;
}

export interface LocationWriteSummary {
  /** Rows newly written to driver_location_history (replays excluded). */
  readonly historyRows: number;
  /** Unique drivers whose current_location update was attempted. */
  readonly driversUpdated: number;
}

function boundedNumeric(field: LocationBoundedField, value: number | null): string | null {
  const bounded = boundLocationField(field, value);
  return bounded === null ? null : bounded.toFixed(2);
}

export async function writeLocationBatch(
  deps: LocationWriterDeps,
  items: readonly LocationIngestItem[],
): Promise<LocationWriteSummary> {
  if (items.length === 0) {
    return { historyRows: 0, driversUpdated: 0 };
  }

  const latestByDriver = new Map<string, LocationIngestItem>();
  for (const item of items) {
    const prev = latestByDriver.get(item.payload.driverId);
    if (
      prev === undefined ||
      new Date(item.payload.recordedAt) > new Date(prev.payload.recordedAt)
    ) {
      latestByDriver.set(item.payload.driverId, item);
    }
  }

  const historyRows = await deps.history.recordIngestBatch(
    items.map((item) => ({
      driverId: item.payload.driverId,
      orderId: item.payload.orderId,
      location: {
        type: 'Point',
        coordinates: [item.payload.lng, item.payload.lat],
      },
      accuracyMeters: boundedNumeric('accuracyMeters', item.payload.accuracyMeters),
      speedMps: boundedNumeric('speedMps', item.payload.speedMps),
      headingDeg: boundedNumeric('headingDeg', item.payload.headingDeg),
      batteryPct: null,
      recordedAt: new Date(item.payload.recordedAt),
      ingestKey: item.streamId,
    })),
    Array.from(latestByDriver.values()).map((item) => ({
      driverId: item.payload.driverId,
      location: { type: 'Point', coordinates: [item.payload.lng, item.payload.lat] },
      recordedAt: new Date(item.payload.recordedAt),
    })),
  );

  return { historyRows, driversUpdated: latestByDriver.size };
}
