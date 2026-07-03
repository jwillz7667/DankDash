'use server';

/**
 * Next.js server actions for the Disputes surface. Each action builds a
 * request-scoped `ApiClient` from the Auth.js session and proxies to the
 * typed call in `lib/api/vendor-disputes.ts` — the access token never leaves
 * the server runtime. Resolving revalidates the Disputes page so the queue
 * reflects the change on the next render.
 *
 * Next.js 15 restricts `'use server'` top-level exports to async functions;
 * the `NoDispensaryContextError` guard is reused from the orders surface.
 */
import { revalidatePath } from 'next/cache';
import { buildServerApiClient } from '../api/server-client.js';
import {
  resolveVendorDispute,
  type ResolveDisputeInput,
  type VendorDispute,
} from '../api/vendor-disputes.js';
import { NoDispensaryContextError } from '../orders/actions-errors.js';
import type { ApiClient } from '../api/client.js';

async function authedClient(): Promise<ApiClient> {
  const ctx = await buildServerApiClient();
  if (ctx?.dispensary == null) {
    throw new NoDispensaryContextError();
  }
  return ctx.client;
}

export async function resolveDisputeAction(
  orderId: string,
  input: ResolveDisputeInput,
): Promise<VendorDispute> {
  const dispute = await resolveVendorDispute(await authedClient(), orderId, input);
  revalidatePath('/disputes');
  return dispute;
}
