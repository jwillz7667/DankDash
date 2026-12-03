import { MailPlus } from 'lucide-react';
import { type Metadata } from 'next';
import { redirect } from 'next/navigation';
import { type ReactNode } from 'react';
import { auth } from '../../../auth.js';
import { InvitationsPanel } from '../../../components/auth/invitations-panel.js';
import { Logo } from '../../../components/brand/logo.js';
import { buildSessionApiClient } from '../../../lib/api/server-client.js';
import { type DispensaryMembership } from '../../../lib/api/types.js';
import { acceptInvitationAction } from '../../../lib/invitations/actions.js';
import { createLogger } from '../../../lib/log.js';

export const metadata: Metadata = {
  title: 'Invitations — DankDash for Business',
};

export const dynamic = 'force-dynamic';

const log = createLogger('invitations-page');

/**
 * "Accept invitation" screen (C-6). Users whose only staff memberships
 * are pending invites land here after sign-in (middleware confines them
 * to it); users with an active store can reach it from the top bar to
 * accept further invites. Lists every membership with its status, read
 * live from `GET /v1/me/dispensaries`.
 */
export default async function InvitationsPage(): Promise<ReactNode> {
  const session = await auth();
  if (!session) {
    redirect('/login');
  }
  if (session.mfaRequired) {
    redirect('/two-factor');
  }

  const ctx = await buildSessionApiClient('invite-acceptance');
  if (ctx === null) {
    redirect('/login');
  }

  let memberships: readonly DispensaryMembership[] | null;
  try {
    memberships = (await ctx.client.listMyDispensaries()).memberships;
  } catch (error) {
    log.error('could not load memberships for the invitations screen', { error });
    memberships = null;
  }

  return (
    <div className="space-y-8">
      <div className="flex flex-col items-center gap-3">
        <Logo variant="mark" height={48} />
        <p className="inline-flex items-center gap-1.5 rounded-full bg-moss-50 px-2.5 py-1 text-2xs font-semibold uppercase tracking-wider text-moss-700">
          <MailPlus aria-hidden="true" className="h-3 w-3" />
          Invitations
        </p>
      </div>
      <div className="rounded-2xl border border-outline bg-surface p-8 shadow-md">
        <header className="mb-6 space-y-1.5 text-center">
          <h1 className="text-2xl font-semibold tracking-tight text-foreground">
            Your dispensaries
          </h1>
          <p className="text-sm text-muted">
            Accept an invitation to start working with that store in DankDash for Business.
          </p>
        </header>
        {memberships === null ? (
          <p role="alert" className="text-sm text-danger">
            We couldn’t load your invitations. Refresh the page to try again.
          </p>
        ) : (
          <InvitationsPanel
            email={session.user.email}
            memberships={memberships}
            accept={acceptInvitationAction}
          />
        )}
      </div>
    </div>
  );
}
