import { describe, expect, it, vi } from 'vitest';
import { writeLocationBatch } from './location-ingest.writer.js';
import type { LocationIngestItem } from './types.js';
import type { DriverLocationHistoryRepository, GeoPoint } from '@dankdash/db';

function item(args: {
  readonly streamId?: string;
  readonly driverId: string;
  readonly orderId?: string | null;
  readonly customerId?: string | null;
  readonly lat: number;
  readonly lng: number;
  readonly accuracyMeters?: number | null;
  readonly speedMps?: number | null;
  readonly headingDeg?: number | null;
  readonly recordedAt: string;
}): LocationIngestItem {
  return {
    streamId: args.streamId ?? '0-0',
    payload: {
      driverId: args.driverId,
      orderId: args.orderId ?? null,
      customerId: args.customerId ?? null,
      dispensaryId: null,
      lat: args.lat,
      lng: args.lng,
      accuracyMeters: args.accuracyMeters ?? null,
      speedMps: args.speedMps ?? null,
      headingDeg: args.headingDeg ?? null,
      recordedAt: args.recordedAt,
    },
  };
}

interface UpdateCall {
  readonly driverId: string;
  readonly location: GeoPoint;
  readonly recordedAt: Date;
}

function buildDeps() {
  const updateCalls: UpdateCall[] = [];
  // Mirrors the repo contract: rows + current locations in one call (one tx).
  const recordIngestBatch = vi
    .fn<(rows: readonly unknown[], current: readonly UpdateCall[]) => Promise<number>>()
    .mockImplementation((rows, current) => {
      updateCalls.push(...current);
      return Promise.resolve(rows.length);
    });
  const history = { recordIngestBatch } as unknown as DriverLocationHistoryRepository;
  // Kept for call-site symmetry with the old two-repo signature.
  const recordBatch = recordIngestBatch;
  return { history, recordBatch, updateCalls };
}

const DRIVER_A = '00000000-0000-0000-0000-00000000000a';
const DRIVER_B = '00000000-0000-0000-0000-00000000000b';

describe('writeLocationBatch', () => {
  it('is a no-op for empty input', async () => {
    const { history, recordBatch } = buildDeps();

    const summary = await writeLocationBatch({ history }, []);

    expect(summary).toEqual({ historyRows: 0, driversUpdated: 0 });
    expect(recordBatch).not.toHaveBeenCalled();
  });

  it('bulk-inserts every item and updates each driver once with the latest point', async () => {
    const { history, recordBatch, updateCalls } = buildDeps();

    const items = [
      item({
        driverId: DRIVER_A,
        lat: 44.97,
        lng: -93.265,
        accuracyMeters: 8.5,
        recordedAt: '2026-05-19T12:00:00.000Z',
      }),
      item({
        driverId: DRIVER_A,
        lat: 44.98,
        lng: -93.27,
        accuracyMeters: 6.25,
        speedMps: 3.5,
        headingDeg: 270,
        recordedAt: '2026-05-19T12:00:05.000Z',
      }),
      item({
        driverId: DRIVER_B,
        lat: 45.0,
        lng: -93.3,
        recordedAt: '2026-05-19T12:00:01.000Z',
      }),
    ];

    const summary = await writeLocationBatch({ history }, items);

    expect(summary).toEqual({ historyRows: 3, driversUpdated: 2 });
    expect(recordBatch).toHaveBeenCalledOnce();

    const recordedRows = recordBatch.mock.calls[0]?.[0] as ReadonlyArray<{
      driverId: string;
      location: GeoPoint;
      accuracyMeters: string | null;
      speedMps: string | null;
      headingDeg: string | null;
      recordedAt: Date;
    }>;
    expect(recordedRows).toHaveLength(3);
    expect(recordedRows[0]?.location).toEqual({ type: 'Point', coordinates: [-93.265, 44.97] });
    expect(recordedRows[0]?.accuracyMeters).toBe('8.50');
    expect(recordedRows[1]?.speedMps).toBe('3.50');
    expect(recordedRows[1]?.headingDeg).toBe('270.00');
    expect(recordedRows[2]?.accuracyMeters).toBeNull();

    expect(updateCalls).toHaveLength(2);
    const byDriver = new Map(updateCalls.map((c) => [c.driverId, c]));

    expect(byDriver.get(DRIVER_A)?.location).toEqual({
      type: 'Point',
      coordinates: [-93.27, 44.98],
    });
    expect(byDriver.get(DRIVER_A)?.recordedAt).toEqual(new Date('2026-05-19T12:00:05.000Z'));
    expect(byDriver.get(DRIVER_B)?.location).toEqual({
      type: 'Point',
      coordinates: [-93.3, 45.0],
    });
    expect(byDriver.get(DRIVER_B)?.recordedAt).toEqual(new Date('2026-05-19T12:00:01.000Z'));
  });

  it('updates drivers.current_location for an idle ping with a null orderId', async () => {
    // Regression guard for online-idle dispatch: a driver on shift but not
    // on a delivery emits `driver:location:update` with no order, so the
    // stream envelope carries orderId=null. The current-location write must
    // NOT be gated on orderId — dispatch's candidate query reads
    // `drivers.current_location` (WHERE current_order_id IS NULL), so
    // dropping this write would make idle drivers invisible to scoring.
    const { history, recordBatch, updateCalls } = buildDeps();

    const summary = await writeLocationBatch({ history }, [
      item({
        driverId: DRIVER_A,
        orderId: null,
        lat: 44.987,
        lng: -93.273,
        recordedAt: '2026-05-19T12:00:00.000Z',
      }),
    ]);

    expect(summary).toEqual({ historyRows: 1, driversUpdated: 1 });
    expect(updateCalls).toHaveLength(1);
    expect(updateCalls[0]?.driverId).toBe(DRIVER_A);
    expect(updateCalls[0]?.location).toEqual({ type: 'Point', coordinates: [-93.273, 44.987] });

    // The history row still records the null orderId — only current-location
    // ignores it. Proves we route the same idle envelope to both writes.
    const recordedRows = recordBatch.mock.calls[0]?.[0] as ReadonlyArray<{
      orderId: string | null;
    }>;
    expect(recordedRows[0]?.orderId).toBeNull();
  });

  it('picks the latest ping per driver even when out-of-order in the batch', async () => {
    const { history, updateCalls } = buildDeps();

    await writeLocationBatch({ history }, [
      item({ driverId: DRIVER_A, lat: 1, lng: 1, recordedAt: '2026-05-19T12:00:05.000Z' }),
      item({ driverId: DRIVER_A, lat: 2, lng: 2, recordedAt: '2026-05-19T12:00:01.000Z' }),
      item({ driverId: DRIVER_A, lat: 3, lng: 3, recordedAt: '2026-05-19T12:00:09.000Z' }),
      item({ driverId: DRIVER_A, lat: 4, lng: 4, recordedAt: '2026-05-19T12:00:07.000Z' }),
    ]);

    expect(updateCalls).toHaveLength(1);
    expect(updateCalls[0]?.location).toEqual({ type: 'Point', coordinates: [3, 3] });
    expect(updateCalls[0]?.recordedAt).toEqual(new Date('2026-05-19T12:00:09.000Z'));
  });

  it('keys every history row by its stream entry id (audit L-5)', async () => {
    const { history, recordBatch } = buildDeps();
    await writeLocationBatch({ history }, [
      item({
        streamId: '1700-0',
        driverId: DRIVER_A,
        lat: 1,
        lng: 1,
        recordedAt: '2026-05-19T12:00:00.000Z',
      }),
      item({
        streamId: '1700-1',
        driverId: DRIVER_B,
        lat: 1,
        lng: 1,
        recordedAt: '2026-05-19T12:00:00.000Z',
      }),
    ]);
    const rows = recordBatch.mock.calls[0]?.[0] as ReadonlyArray<{ ingestKey: string }>;
    expect(rows.map((r) => r.ingestKey)).toEqual(['1700-0', '1700-1']);
  });

  it('writes NULL for telemetry that would overflow the numeric columns (audit H-20)', async () => {
    const { history, recordBatch } = buildDeps();
    await writeLocationBatch({ history }, [
      item({
        driverId: DRIVER_A,
        lat: 1,
        lng: 1,
        accuracyMeters: 5_000_000,
        speedMps: 12_000,
        headingDeg: 400,
        recordedAt: '2026-05-19T12:00:00.000Z',
      }),
    ]);
    const rows = recordBatch.mock.calls[0]?.[0] as ReadonlyArray<Record<string, unknown>>;
    expect(rows[0]).toMatchObject({ accuracyMeters: null, speedMps: null, headingDeg: null });
  });

  it('reports only newly inserted rows (replays are skipped by the repo)', async () => {
    const { history, recordBatch } = buildDeps();
    recordBatch.mockResolvedValueOnce(0);
    const summary = await writeLocationBatch({ history }, [
      item({ driverId: DRIVER_A, lat: 1, lng: 1, recordedAt: '2026-05-19T12:00:00.000Z' }),
    ]);
    expect(summary).toEqual({ historyRows: 0, driversUpdated: 1 });
  });
});
