/**
 * Typed Metrc REST client.
 *
 * Composes {@link HttpClient} for transport and {@link buildBasicAuthHeader}
 * for per-request credentials. Each public method:
 *
 *   1. Builds the URL with the per-facility `licenseNumber` query param.
 *   2. Builds the Basic-auth header from the constant vendor key + the
 *      per-facility user key supplied at the call site.
 *   3. Sends the request through HttpClient (which handles retries on
 *      idempotent verbs and 5xx-ish statuses).
 *   4. On 2xx, parses the body through the matching Zod schema and
 *      converts the upstream PascalCase shape to the public camelCase
 *      domain type.
 *   5. On any non-2xx, raises `ExternalServiceError('metrc', ...)` with
 *      a structured payload preview the worker can log and triage
 *      against. 401/403/404 carry their original status so the worker
 *      knows the difference between "credentials wrong" and "Metrc is
 *      having a bad day".
 *
 * Why we do *not* implement an in-process token cache the way Aeropay
 * does: Metrc uses HTTP Basic auth with two long-lived keys and no
 * refresh/expiry semantics. Every request just rebuilds the header from
 * the two keys — there's nothing to cache.
 *
 * Idempotency: Metrc itself does not honor an `Idempotency-Key` header.
 * We get dedup for `createReceipt` via DB-level uniqueness on
 * `metrc_transactions.order_id` (the worker only ever schedules one
 * receipt per order). The HTTP layer is therefore configured to NOT
 * retry POSTs — a network flake mid-POST might leave us uncertain
 * whether the receipt landed, and the safe move is to fail loudly and
 * let the reconciliation cron resolve the truth from `/receipts/active`.
 */
import { ExternalServiceError } from '@dankdash/types';
import { buildBasicAuthHeader } from './auth.js';
import { classifyStatus } from './errors.js';
import { type HttpClient, type HttpMethod, type HttpResponse } from './http.js';
import {
  ReceiptListResponseSchema,
  ReceiptResponseSchema,
  type ReceiptResponse,
} from './schemas.js';
import {
  type CreateReceiptInput,
  type CreateReceiptOutcome,
  type GetReceiptInput,
  type ListActiveReceiptsInput,
  type ListReceiptsInput,
  type MetrcReceipt,
  type MetrcReceiptTransaction,
} from './types.js';
import type { z } from 'zod';

const SERVICE = 'metrc';

/**
 * Metrc v2 list endpoints are paged. Paging is off unless `pageSize` is
 * sent, and the maximum page size is set per state: the published
 * Metrc Web API documentation caps it at 20 on some state hosts (e.g.
 * https://api-il.metrc.com/Documentation/PrintableList) and 50 on others
 * (e.g. https://api-me.metrc.com/Documentation/PrintableList). 20 is the
 * lowest published cap, so it is safe on every state host including MN.
 */
export const DEFAULT_LIST_PAGE_SIZE = 20;

/**
 * Metrc rejects `lastModifiedStart..lastModifiedEnd` ranges wider than
 * 24 hours on its list endpoints, so the client slices any wider window
 * into consecutive 24h requests rather than letting the caller hit a 4xx.
 */
export const MAX_LAST_MODIFIED_WINDOW_MS = 24 * 60 * 60_000;

/**
 * Hard ceiling on pages walked per 24h slice. At 20 receipts per page this
 * is 10 000 receipts in one day for one license, far beyond any real
 * dispensary; hitting it means the paging metadata is lying and we would
 * otherwise loop forever.
 */
const MAX_PAGES_PER_SLICE = 500;

export interface MetrcClientConfig {
  /** e.g. `https://api-mn.metrc.com` — no trailing slash required. */
  readonly apiBaseUrl: string;
  /** Vendor API key, scoped to the integration partner (us). */
  readonly vendorKey: string;
  readonly http: HttpClient;
  /**
   * Clock injector — defaults to `() => new Date()` in production.
   * Tests pin it so `acceptedAt` is deterministic without faking
   * globals.
   */
  readonly clock?: () => Date;
  /** Page size for list endpoints. Defaults to {@link DEFAULT_LIST_PAGE_SIZE}. */
  readonly listPageSize?: number;
}

export class MetrcClient {
  private readonly apiBaseUrl: string;
  private readonly vendorKey: string;
  private readonly http: HttpClient;
  private readonly clock: () => Date;
  private readonly listPageSize: number;

  constructor(config: MetrcClientConfig) {
    this.apiBaseUrl = config.apiBaseUrl.replace(/\/+$/, '');
    this.vendorKey = config.vendorKey;
    this.http = config.http;
    this.clock = config.clock ?? ((): Date => new Date());
    const pageSize = config.listPageSize ?? DEFAULT_LIST_PAGE_SIZE;
    if (!Number.isInteger(pageSize) || pageSize < 1) {
      throw new ExternalServiceError(SERVICE, 'listPageSize must be a positive integer', {
        listPageSize: pageSize,
        failureKind: 'local',
      });
    }
    this.listPageSize = pageSize;
  }

  /**
   * POST a sales receipt for one order.
   *
   * Metrc's POST endpoints accept an array of receipts and return 200
   * with an empty body on success. We always send a single-element
   * array — batching multiple orders into one POST would couple their
   * fate (one bad transaction line fails the whole batch) and tangle
   * the per-order retry semantics the worker depends on. The marginal
   * latency saving isn't worth the operational tax.
   *
   * `externalReceiptNumber` is sent as Metrc's `ExternalReceiptNumber`,
   * which Metrc stores and echoes on every receipt read. The worker puts
   * the order id there so reconciliation and the post-timeout lookup can
   * find our receipt exactly instead of guessing from package tags.
   */
  async createReceipt(input: CreateReceiptInput): Promise<CreateReceiptOutcome> {
    assertNonEmpty(input.licenseNumber, 'licenseNumber');
    assertNonEmpty(input.userKey, 'userKey');
    assertTransactionsPresent(input.transactions);

    const body: ReadonlyArray<Record<string, unknown>> = [
      {
        SalesDateTime: input.salesDateTime.toISOString(),
        SalesCustomerType: input.salesCustomerType,
        ...(input.externalReceiptNumber !== undefined
          ? { ExternalReceiptNumber: input.externalReceiptNumber }
          : {}),
        ...(input.patientLicenseNumber !== undefined
          ? { PatientLicenseNumber: input.patientLicenseNumber }
          : {}),
        Transactions: input.transactions.map((line) => ({
          PackageLabel: line.packageLabel,
          Quantity: line.quantity,
          UnitOfMeasure: line.unitOfMeasure,
          TotalAmount: centsToDollars(line.totalAmountCents),
        })),
      },
    ];

    await this.request({
      method: 'POST',
      path: '/sales/v2/receipts',
      licenseNumber: input.licenseNumber,
      userKey: input.userKey,
      body,
      // A 2xx on create is success whatever the body says; parsing it
      // could only turn an accepted receipt into a spurious failure.
      ignoreResponseBody: true,
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    });

    // Metrc returns 200 with an empty body; surface the local clock so
    // the worker can persist a deterministic `reported_at` and the
    // reconciliation cron has a tight window to scan.
    return { acceptedAt: this.clock() };
  }

  /**
   * Receipts in the `active` state whose `LastModified` falls in the
   * window. Walks every page of every 24h slice; see
   * {@link DEFAULT_LIST_PAGE_SIZE} and {@link MAX_LAST_MODIFIED_WINDOW_MS}.
   */
  async listActiveReceipts(input: ListActiveReceiptsInput): Promise<MetrcReceipt[]> {
    return this.listReceipts({ ...input, state: 'active' });
  }

  /**
   * Receipts that Metrc has moved to `inactive` (finalized or voided).
   * A finalized receipt leaves the active list, so lookups and
   * reconciliation must read both.
   */
  async listInactiveReceipts(input: ListActiveReceiptsInput): Promise<MetrcReceipt[]> {
    return this.listReceipts({ ...input, state: 'inactive' });
  }

  /**
   * Paged, window-sliced listing.
   *
   * Contract (Metrc Web API v2, documented per state host under
   * `/Documentation/PrintableList`, e.g.
   * https://api-oh.metrc.com/Documentation/PrintableList): list endpoints
   * take `lastModifiedStart`, `lastModifiedEnd`, `pageNumber` and
   * `pageSize`, and answer with an envelope
   * `{ Data: [...], Total, TotalRecords, PageSize, RecordsOnPage,
   * CurrentPage, TotalPages }`. The schema also accepts a bare array (the
   * v1 shape, and what Metrc returns when paging is off) so a host that
   * ignores `pageSize` still parses.
   */
  async listReceipts(input: ListReceiptsInput): Promise<MetrcReceipt[]> {
    assertNonEmpty(input.licenseNumber, 'licenseNumber');
    assertNonEmpty(input.userKey, 'userKey');
    if (input.lastModifiedEnd.getTime() <= input.lastModifiedStart.getTime()) {
      throw new ExternalServiceError(
        SERVICE,
        'lastModifiedEnd must be strictly after lastModifiedStart',
        {
          start: input.lastModifiedStart.toISOString(),
          end: input.lastModifiedEnd.toISOString(),
          failureKind: 'local',
        },
      );
    }

    const byId = new Map<number, MetrcReceipt>();
    for (const slice of sliceWindow(
      input.lastModifiedStart,
      input.lastModifiedEnd,
      MAX_LAST_MODIFIED_WINDOW_MS,
    )) {
      for (let page = 1; ; page += 1) {
        if (page > MAX_PAGES_PER_SLICE) {
          throw new ExternalServiceError(SERVICE, 'receipt list paging did not terminate', {
            state: input.state,
            sliceStart: slice.start.toISOString(),
            maxPages: MAX_PAGES_PER_SLICE,
            failureKind: 'local',
          });
        }
        const query = new URLSearchParams({
          lastModifiedStart: slice.start.toISOString(),
          lastModifiedEnd: slice.end.toISOString(),
          pageNumber: String(page),
          pageSize: String(this.listPageSize),
        });
        const path = `/sales/v2/receipts/${input.state}`;
        const json = await this.request({
          method: 'GET',
          path: `${path}?${query.toString()}`,
          licenseNumber: input.licenseNumber,
          userKey: input.userKey,
          ...(input.signal !== undefined ? { signal: input.signal } : {}),
        });
        const parsed = parseOrThrow(ReceiptListResponseSchema, json, path);
        for (const receipt of parsed.data) {
          // A receipt modified exactly on a slice boundary can be returned
          // by both slices; the id is Metrc's primary key.
          byId.set(receipt.Id, toReceipt(receipt));
        }
        const lastPage =
          parsed.totalPages === undefined
            ? parsed.data.length < this.listPageSize
            : page >= parsed.totalPages;
        if (lastPage || parsed.data.length === 0) break;
      }
    }
    return [...byId.values()];
  }

  async getReceipt(input: GetReceiptInput): Promise<MetrcReceipt> {
    assertNonEmpty(input.licenseNumber, 'licenseNumber');
    assertNonEmpty(input.userKey, 'userKey');
    if (!Number.isInteger(input.id) || input.id < 1) {
      throw new ExternalServiceError(SERVICE, 'receipt id must be a positive integer', {
        id: input.id,
        failureKind: 'local',
      });
    }
    const json = await this.request({
      method: 'GET',
      path: `/sales/v2/receipts/${String(input.id)}`,
      licenseNumber: input.licenseNumber,
      userKey: input.userKey,
    });
    return toReceipt(parseOrThrow(ReceiptResponseSchema, json, '/sales/v2/receipts/:id'));
  }

  private async request(opts: {
    readonly method: HttpMethod;
    /** Path possibly already containing a `?...` query string. */
    readonly path: string;
    readonly licenseNumber: string;
    readonly userKey: string;
    readonly body?: unknown;
    readonly signal?: AbortSignal;
    readonly ignoreResponseBody?: boolean;
  }): Promise<unknown> {
    const sep = opts.path.includes('?') ? '&' : '?';
    const url = `${this.apiBaseUrl}${opts.path}${sep}licenseNumber=${encodeURIComponent(opts.licenseNumber)}`;

    const headers: Record<string, string> = {
      Accept: 'application/json',
      Authorization: buildBasicAuthHeader(this.vendorKey, opts.userKey),
    };
    if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }

    const resp = await this.http.send({
      method: opts.method,
      url,
      headers,
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    });

    if (resp.statusCode >= 200 && resp.statusCode < 300) {
      if (opts.ignoreResponseBody === true) return null;
      // Metrc's create endpoints return 200 with an empty body — guard
      // against that before handing to JSON.parse so the caller doesn't
      // get a spurious `Unexpected end of JSON input` masking the
      // success.
      if (resp.body.trim().length === 0) return null;
      return parseJsonOrThrow(resp.body, opts.path);
    }

    throw mapErrorResponse(opts.method, opts.path, resp);
  }
}

function toReceipt(parsed: ReceiptResponse): MetrcReceipt {
  return {
    id: parsed.Id,
    receiptNumber: parsed.ReceiptNumber,
    externalReceiptNumber: parsed.ExternalReceiptNumber ?? null,
    salesDateTime: new Date(parsed.SalesDateTime),
    salesCustomerType: parsed.SalesCustomerType,
    totalPackages: parsed.TotalPackages,
    totalPrice: parsed.TotalPrice,
    transactions: parsed.Transactions.map(toReceiptTransaction),
    lastModified: new Date(parsed.LastModified),
  };
}

function toReceiptTransaction(t: ReceiptResponse['Transactions'][number]): MetrcReceiptTransaction {
  return {
    packageId: t.PackageId,
    packageLabel: t.PackageLabel,
    productName: t.ProductName,
    quantity: t.Quantity,
    unitOfMeasure: t.UnitOfMeasure,
    totalPrice: t.TotalPrice,
  };
}

function parseJsonOrThrow(body: string, path: string): unknown {
  try {
    return JSON.parse(body);
  } catch (err) {
    throw new ExternalServiceError(
      SERVICE,
      `response body for ${path} was not valid JSON`,
      { bodyPreview: body.slice(0, 256), failureKind: 'local' },
      err,
    );
  }
}

/**
 * Generic is split across `Output, Def, unknown` so TS infers from the
 * schema's *output* shape rather than collapsing input/output. The naive
 * `z.ZodType<T>` form (T defaults to both input AND output) trips on
 * schemas that compose `.transform(...)` with `.passthrough()` — the
 * caller ends up with `TotalPrice: string | number` instead of the
 * transformed `string`. Pinning the third generic to `unknown` keeps the
 * input wide while letting the output flow through.
 */
function parseOrThrow<TOut>(
  schema: z.ZodType<TOut, z.ZodTypeDef, unknown>,
  json: unknown,
  path: string,
): TOut {
  const result = schema.safeParse(json);
  if (!result.success) {
    throw new ExternalServiceError(SERVICE, `response for ${path} failed schema validation`, {
      issues: result.error.issues.map((i) => ({
        path: i.path.join('.'),
        message: i.message,
      })),
      failureKind: 'local',
    });
  }
  return result.data;
}

function mapErrorResponse(
  method: HttpMethod,
  path: string,
  resp: HttpResponse,
): ExternalServiceError {
  const preview = resp.body.slice(0, 512);
  return new ExternalServiceError(SERVICE, `Metrc returned status ${String(resp.statusCode)}`, {
    method,
    path,
    status: resp.statusCode,
    bodyPreview: preview,
    failureKind: classifyStatus(resp.statusCode),
  });
}

function assertNonEmpty(value: string, field: string): void {
  if (value.length === 0) {
    throw new ExternalServiceError(SERVICE, `${field} must be a non-empty string`, {
      field,
      failureKind: 'local',
    });
  }
}

function assertTransactionsPresent(
  transactions: ReadonlyArray<unknown> | undefined,
): asserts transactions is ReadonlyArray<unknown> {
  if (transactions === undefined || transactions.length === 0) {
    throw new ExternalServiceError(SERVICE, 'createReceipt requires at least one transaction', {
      transactionCount: transactions?.length ?? 0,
      failureKind: 'local',
    });
  }
}

/**
 * Convert integer cents to a dollar-precision string Metrc accepts.
 * We deliberately format with toFixed(2) — Metrc emits numbers in the
 * receipt response but accepts numbers or strings on input; the string
 * form rules out a `999.999999` from a careless float.
 */
function centsToDollars(cents: number): string {
  if (!Number.isInteger(cents) || cents < 0) {
    throw new ExternalServiceError(SERVICE, 'totalAmountCents must be a non-negative integer', {
      cents,
      failureKind: 'local',
    });
  }
  return (cents / 100).toFixed(2);
}

interface WindowSlice {
  readonly start: Date;
  readonly end: Date;
}

/** Splits `[start, end)` into consecutive slices no wider than `maxMs`. */
export function sliceWindow(start: Date, end: Date, maxMs: number): WindowSlice[] {
  const slices: WindowSlice[] = [];
  let cursor = start.getTime();
  const endMs = end.getTime();
  while (cursor < endMs) {
    const sliceEnd = Math.min(cursor + maxMs, endMs);
    slices.push({ start: new Date(cursor), end: new Date(sliceEnd) });
    cursor = sliceEnd;
  }
  return slices;
}
