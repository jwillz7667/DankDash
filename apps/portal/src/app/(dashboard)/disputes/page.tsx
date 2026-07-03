import { AlertTriangle } from 'lucide-react';
import { type Metadata } from 'next';
import { redirect } from 'next/navigation';
import { type ReactNode } from 'react';
import { DisputesBoard } from '../../../components/disputes/disputes-board.js';
import { Card, CardBody } from '../../../components/ui/card.js';
import { buildServerApiClient } from '../../../lib/api/server-client.js';
import {
  listVendorDisputes,
  type VendorDisputeListResult,
} from '../../../lib/api/vendor-disputes.js';
import { resolveDisputeAction } from '../../../lib/disputes/actions.js';
import type { DisputeActions } from '../../../lib/disputes/disputes-actions.js';

export const metadata: Metadata = {
  title: 'Disputes — DankDash for Business',
};

/**
 * Vendor disputes queue. Server-renders the open disputes off a single
 * `GET /v1/vendor/disputes?status=open` call. `force-dynamic` because the
 * data is per-vendor (X-Dispensary-Id is session-scoped) and must not be
 * cached across principals.
 *
 * Budtenders can see orders, but resolving a dispute can issue a refund, so
 * the surface is manager+ (matching the API's role guard on the resolve
 * endpoint being generous but the refund flow being sensitive); a budtender
 * who navigates here is redirected to /dashboard.
 */
export const dynamic = 'force-dynamic';

export default async function DisputesPage(): Promise<ReactNode> {
  const ctx = await buildServerApiClient();
  if (ctx === null) {
    redirect('/login');
  }
  if (ctx.dispensary === null) {
    return <NoDispensaryContext />;
  }
  if (ctx.dispensary.staffRole === 'budtender') {
    redirect('/dashboard');
  }

  let result: VendorDisputeListResult;
  try {
    result = await listVendorDisputes(ctx.client, { status: 'open' });
  } catch (error) {
    return <DisputesFetchError storeName={ctx.dispensary.name} error={error} />;
  }

  const actions: DisputeActions = { resolve: resolveDisputeAction };

  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-6">
      <header className="space-y-1.5">
        <h1 className="text-3xl font-semibold tracking-tight text-foreground">Disputes</h1>
        <p className="text-sm text-muted">
          Customer-reported issues on delivered orders. Resolve each one by issuing a refund or
          recording a no-action decision — the customer is notified either way.
        </p>
      </header>
      <DisputesBoard disputes={result.disputes} actions={actions} />
    </div>
  );
}

function NoDispensaryContext(): ReactNode {
  return (
    <div className="mx-auto flex w-full max-w-2xl flex-col gap-4 py-12">
      <Card>
        <CardBody className="space-y-3 text-center">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-warning-soft text-warning">
            <AlertTriangle aria-hidden="true" className="h-5 w-5" />
          </div>
          <h2 className="text-base font-semibold tracking-tight text-foreground">
            No dispensary context
          </h2>
          <p className="text-sm text-muted">
            Disputes are scoped to an active dispensary. Accept your invitation or contact your
            owner to grant access.
          </p>
        </CardBody>
      </Card>
    </div>
  );
}

function DisputesFetchError({
  storeName,
  error,
}: {
  readonly storeName: string;
  readonly error: unknown;
}): ReactNode {
  void error;
  return (
    <div className="mx-auto flex w-full max-w-2xl flex-col gap-4 py-12">
      <Card>
        <CardBody className="space-y-3 text-center">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-danger-soft text-danger">
            <AlertTriangle aria-hidden="true" className="h-5 w-5" />
          </div>
          <h2 className="text-base font-semibold tracking-tight text-foreground">
            Couldn't load disputes
          </h2>
          <p className="text-sm text-muted">
            We couldn't load disputes for {storeName}. Refresh the page; if it keeps failing, ping
            DankDash support.
          </p>
        </CardBody>
      </Card>
    </div>
  );
}
