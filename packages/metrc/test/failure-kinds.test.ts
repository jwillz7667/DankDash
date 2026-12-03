/**
 * Failure taxonomy + v2 list contract coverage (audit C-3, M-10, M-27).
 *
 * The worker relies on `failureKind` to decide between "retry now",
 * "look the receipt up before re-POSTing" and "give up"; these tests pin
 * that every error leaving the package carries the right kind.
 */
import { ExternalServiceError } from '@dankdash/types';
import { describe, expect, it, vi } from 'vitest';
import { MetrcClient, sliceWindow } from '../src/client.js';
import {
  classifyStatus,
  classifyTransportError,
  readErrorCode,
  readMetrcFailureKind,
} from '../src/errors.js';
import { HttpClient, type HttpDispatcher, type HttpResponse } from '../src/http.js';

function sysError(code: string, message = code): Error {
  return Object.assign(new Error(message), { code });
}

function ok(body: unknown): HttpResponse {
  return { statusCode: 200, headers: {}, body: JSON.stringify(body) };
}

function receipt(id: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    Id: id,
    ReceiptNumber: `RCP-${String(id)}`,
    SalesDateTime: '2026-05-19T14:55:00Z',
    SalesCustomerType: 'Consumer',
    TotalPackages: 1,
    TotalPrice: 10,
    Transactions: [
      {
        PackageId: 1,
        PackageLabel: 'TAG-1',
        ProductName: 'P',
        Quantity: 1,
        UnitOfMeasure: 'Each',
        TotalPrice: 10,
      },
    ],
    LastModified: '2026-05-19T14:55:10Z',
    ...extra,
  };
}

function client(dispatcher: HttpDispatcher, pageSize?: number): MetrcClient {
  return new MetrcClient({
    apiBaseUrl: 'https://api-mn.metrc.com',
    vendorKey: 'v',
    http: new HttpClient({ dispatcher, retries: 2, sleep: () => Promise.resolve() }),
    clock: () => new Date('2026-05-19T15:00:00Z'),
    ...(pageSize !== undefined ? { listPageSize: pageSize } : {}),
  });
}

const RECEIPT_INPUT = {
  salesDateTime: new Date('2026-05-19T14:00:00Z'),
  salesCustomerType: 'Consumer' as const,
  transactions: [
    {
      packageLabel: 'TAG-1',
      quantity: '1',
      unitOfMeasure: 'Each' as const,
      totalAmountCents: 1000,
    },
  ],
  licenseNumber: 'LIC',
  userKey: 'u',
};

describe('errors helpers', () => {
  it('reads a code from the cause chain', () => {
    const wrapped = new Error('fetch failed', { cause: sysError('ECONNREFUSED') });
    expect(readErrorCode(wrapped)).toBe('ECONNREFUSED');
    expect(readErrorCode('nope')).toBeUndefined();
    expect(readErrorCode(new Error('plain'))).toBeUndefined();
    expect(readErrorCode(null)).toBeUndefined();
  });

  it('classifies transport errors as connect only when nothing can have been sent', () => {
    expect(classifyTransportError(sysError('ECONNREFUSED'))).toBe('connect');
    expect(classifyTransportError(sysError('ENOTFOUND'))).toBe('connect');
    expect(classifyTransportError(sysError('UND_ERR_CONNECT_TIMEOUT'))).toBe('connect');
    expect(classifyTransportError(sysError('ECONNRESET'))).toBe('unknown_outcome');
    expect(classifyTransportError(sysError('UND_ERR_HEADERS_TIMEOUT'))).toBe('unknown_outcome');
    expect(classifyTransportError(new Error('aborted'))).toBe('unknown_outcome');
  });

  it('classifies statuses', () => {
    expect(classifyStatus(429)).toBe('retryable_status');
    expect(classifyStatus(503)).toBe('retryable_status');
    expect(classifyStatus(408)).toBe('retryable_status');
    expect(classifyStatus(502)).toBe('unknown_outcome');
    expect(classifyStatus(504)).toBe('unknown_outcome');
    expect(classifyStatus(500)).toBe('unknown_outcome');
    expect(classifyStatus(400)).toBe('rejected');
    expect(classifyStatus(401)).toBe('rejected');
  });

  it('reads failureKind off errors', () => {
    expect(readMetrcFailureKind(new Error('x'))).toBeUndefined();
    expect(
      readMetrcFailureKind(new ExternalServiceError('metrc', 'x', { failureKind: 'connect' })),
    ).toBe('connect');
    expect(readMetrcFailureKind(new ExternalServiceError('metrc', 'x'))).toBe('local');
  });
});

describe('HttpClient transport tagging', () => {
  it('tags a reset on a non-idempotent POST as unknown_outcome without retrying', async () => {
    const dispatcher = vi.fn<HttpDispatcher>().mockRejectedValue(sysError('ECONNRESET'));
    const err = await client(dispatcher)
      .createReceipt(RECEIPT_INPUT)
      .catch((e: unknown) => e);
    expect(readMetrcFailureKind(err)).toBe('unknown_outcome');
    expect(dispatcher).toHaveBeenCalledTimes(1);
  });

  it('retries a POST in-process when the connection was never established', async () => {
    const dispatcher = vi
      .fn<HttpDispatcher>()
      .mockRejectedValueOnce(sysError('ECONNREFUSED'))
      .mockResolvedValueOnce({ statusCode: 200, headers: {}, body: '' });
    await expect(client(dispatcher).createReceipt(RECEIPT_INPUT)).resolves.toEqual({
      acceptedAt: new Date('2026-05-19T15:00:00Z'),
    });
    expect(dispatcher).toHaveBeenCalledTimes(2);
  });

  it('surfaces connect after the attempt budget as connect', async () => {
    const dispatcher = vi.fn<HttpDispatcher>().mockRejectedValue(sysError('ENOTFOUND'));
    const err = await client(dispatcher)
      .createReceipt(RECEIPT_INPUT)
      .catch((e: unknown) => e);
    expect(readMetrcFailureKind(err)).toBe('connect');
    expect(dispatcher).toHaveBeenCalledTimes(3);
  });

  it('does not retry once the caller aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const dispatcher = vi.fn<HttpDispatcher>().mockRejectedValue(sysError('ECONNREFUSED'));
    await expect(
      client(dispatcher).createReceipt({ ...RECEIPT_INPUT, signal: controller.signal }),
    ).rejects.toBeInstanceOf(ExternalServiceError);
    expect(dispatcher).toHaveBeenCalledTimes(1);
    expect(dispatcher.mock.calls[0]![0].signal).toBe(controller.signal);
  });

  it('does not retry a 502 on POST and tags it unknown_outcome', async () => {
    const dispatcher = vi
      .fn<HttpDispatcher>()
      .mockResolvedValue({ statusCode: 502, headers: {}, body: 'bad gateway' });
    const err = await client(dispatcher)
      .createReceipt(RECEIPT_INPUT)
      .catch((e: unknown) => e);
    expect(readMetrcFailureKind(err)).toBe('unknown_outcome');
    expect(dispatcher).toHaveBeenCalledTimes(1);
  });

  it('treats a 2xx create with a junk body as success', async () => {
    const dispatcher = vi
      .fn<HttpDispatcher>()
      .mockResolvedValue({ statusCode: 200, headers: {}, body: '<html>' });
    await expect(client(dispatcher).createReceipt(RECEIPT_INPUT)).resolves.toBeDefined();
  });

  it('sends ExternalReceiptNumber when supplied', async () => {
    const dispatcher = vi
      .fn<HttpDispatcher>()
      .mockResolvedValue({ statusCode: 200, headers: {}, body: '' });
    await client(dispatcher).createReceipt({
      ...RECEIPT_INPUT,
      externalReceiptNumber: 'order-1',
    });
    const body = JSON.parse(dispatcher.mock.calls[0]![0].body ?? '[]') as Array<
      Record<string, unknown>
    >;
    expect(body[0]!['ExternalReceiptNumber']).toBe('order-1');
  });
});

describe('MetrcClient list paging and window slicing', () => {
  const base = { licenseNumber: 'LIC', userKey: 'u' };

  it('walks every page of the v2 envelope', async () => {
    const dispatcher = vi
      .fn<HttpDispatcher>()
      .mockResolvedValueOnce(ok({ Data: [receipt(1), receipt(2)], TotalPages: 2, Total: 3 }))
      .mockResolvedValueOnce(ok({ Data: [receipt(3)], TotalPages: 2, Total: 3 }));
    const out = await client(dispatcher, 2).listActiveReceipts({
      ...base,
      lastModifiedStart: new Date('2026-05-19T00:00:00Z'),
      lastModifiedEnd: new Date('2026-05-19T12:00:00Z'),
    });
    expect(out.map((r) => r.id)).toEqual([1, 2, 3]);
    expect(dispatcher.mock.calls[0]![0].url).toContain('pageNumber=1');
    expect(dispatcher.mock.calls[0]![0].url).toContain('pageSize=2');
    expect(dispatcher.mock.calls[1]![0].url).toContain('pageNumber=2');
  });

  it('stops on a short page when TotalPages is absent', async () => {
    const dispatcher = vi
      .fn<HttpDispatcher>()
      .mockResolvedValueOnce(ok({ Data: [receipt(1), receipt(2)] }))
      .mockResolvedValueOnce(ok({ Data: [receipt(3)] }));
    const out = await client(dispatcher, 2).listInactiveReceipts({
      ...base,
      lastModifiedStart: new Date('2026-05-19T00:00:00Z'),
      lastModifiedEnd: new Date('2026-05-19T12:00:00Z'),
    });
    expect(out).toHaveLength(3);
    expect(dispatcher.mock.calls[0]![0].url).toContain('/sales/v2/receipts/inactive?');
  });

  it('stops on an empty page even if TotalPages claims more', async () => {
    const dispatcher = vi.fn<HttpDispatcher>().mockResolvedValue(ok({ Data: [], TotalPages: 9 }));
    const out = await client(dispatcher).listActiveReceipts({
      ...base,
      lastModifiedStart: new Date('2026-05-19T00:00:00Z'),
      lastModifiedEnd: new Date('2026-05-19T12:00:00Z'),
    });
    expect(out).toEqual([]);
    expect(dispatcher).toHaveBeenCalledTimes(1);
  });

  it('slices windows wider than 24h and dedupes by id', async () => {
    const dispatcher = vi
      .fn<HttpDispatcher>()
      .mockResolvedValueOnce(ok([receipt(1)]))
      .mockResolvedValueOnce(ok([receipt(1), receipt(2)]))
      .mockResolvedValueOnce(ok([]));
    const out = await client(dispatcher).listActiveReceipts({
      ...base,
      lastModifiedStart: new Date('2026-05-17T00:00:00Z'),
      lastModifiedEnd: new Date('2026-05-19T06:00:00Z'),
    });
    expect(dispatcher).toHaveBeenCalledTimes(3);
    expect(out.map((r) => r.id).sort()).toEqual([1, 2]);
    expect(dispatcher.mock.calls[2]![0].url).toContain(
      'lastModifiedEnd=2026-05-19T06%3A00%3A00.000Z',
    );
  });

  it('echoes ExternalReceiptNumber on read', async () => {
    const dispatcher = vi
      .fn<HttpDispatcher>()
      .mockResolvedValue(ok([receipt(1, { ExternalReceiptNumber: 'order-9' }), receipt(2)]));
    const out = await client(dispatcher).listActiveReceipts({
      ...base,
      lastModifiedStart: new Date('2026-05-19T00:00:00Z'),
      lastModifiedEnd: new Date('2026-05-19T01:00:00Z'),
    });
    expect(out[0]!.externalReceiptNumber).toBe('order-9');
    expect(out[1]!.externalReceiptNumber).toBeNull();
  });

  it('refuses to loop forever on lying paging metadata', async () => {
    const dispatcher = vi
      .fn<HttpDispatcher>()
      .mockImplementation(() => Promise.resolve(ok({ Data: [receipt(1)], TotalPages: 100_000 })));
    await expect(
      client(dispatcher, 1).listActiveReceipts({
        ...base,
        lastModifiedStart: new Date('2026-05-19T00:00:00Z'),
        lastModifiedEnd: new Date('2026-05-19T01:00:00Z'),
      }),
    ).rejects.toThrow(/did not terminate/);
  });

  it('forwards the caller signal on list calls', async () => {
    const controller = new AbortController();
    const dispatcher = vi.fn<HttpDispatcher>().mockResolvedValue(ok([]));
    await client(dispatcher).listActiveReceipts({
      ...base,
      lastModifiedStart: new Date('2026-05-19T00:00:00Z'),
      lastModifiedEnd: new Date('2026-05-19T01:00:00Z'),
      signal: controller.signal,
    });
    expect(dispatcher.mock.calls[0]![0].signal).toBe(controller.signal);
  });

  it('reports an empty 2xx list body as a local schema failure', async () => {
    const dispatcher = vi
      .fn<HttpDispatcher>()
      .mockResolvedValue({ statusCode: 200, headers: {}, body: '  ' });
    const err = await client(dispatcher)
      .listActiveReceipts({
        ...base,
        lastModifiedStart: new Date('2026-05-19T00:00:00Z'),
        lastModifiedEnd: new Date('2026-05-19T01:00:00Z'),
      })
      .catch((e: unknown) => e);
    expect(readMetrcFailureKind(err)).toBe('local');
  });

  it('rejects a bad page size at construction', () => {
    expect(() => client(vi.fn<HttpDispatcher>(), 0)).toThrow(/listPageSize/);
  });

  it('sliceWindow covers the range exactly', () => {
    const slices = sliceWindow(new Date(0), new Date(50), 20);
    expect(slices.map((s) => [s.start.getTime(), s.end.getTime()])).toEqual([
      [0, 20],
      [20, 40],
      [40, 50],
    ]);
  });
});
