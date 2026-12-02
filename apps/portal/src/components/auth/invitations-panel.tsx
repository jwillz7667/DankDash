'use client';

/**
 * Staff memberships and pending invitations (C-6). Accepted stores show
 * as active; pending invites (`acceptedAt === null`) get an Accept button.
 * Accepting runs a server action that calls the API and reloads the
 * session (role, MFA requirement, active dispensary), then navigates to
 * wherever the reloaded session needs to go next.
 */
import { useRouter } from 'next/navigation';
import { signOut } from 'next-auth/react';
import { useState, type ReactNode } from 'react';
import { type DispensaryMembership } from '../../lib/api/types.js';
import { type AcceptInvitationResult } from '../../lib/invitations/accept.js';
import { createLogger } from '../../lib/log.js';
import { Badge } from '../ui/badge.js';
import { Button } from '../ui/button.js';

export interface InvitationsPanelProps {
  readonly email: string;
  readonly memberships: readonly DispensaryMembership[];
  readonly accept: (dispensaryId: string) => Promise<AcceptInvitationResult>;
}

const log = createLogger('invitations-panel');

const ROLE_LABEL: Record<DispensaryMembership['staffRole'], string> = {
  budtender: 'Budtender',
  manager: 'Manager',
  owner: 'Owner',
};

export function InvitationsPanel({ email, memberships, accept }: InvitationsPanelProps): ReactNode {
  const router = useRouter();
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const handleAccept = async (dispensaryId: string): Promise<void> => {
    setError(null);
    setPendingId(dispensaryId);
    try {
      const result = await accept(dispensaryId);
      if (!result.ok) {
        setError(result.message);
        return;
      }
      router.replace(result.next);
      router.refresh();
    } catch (err) {
      log.error('accept invitation action failed', { error: err });
      setError('We couldn’t accept this invitation. Please try again.');
    } finally {
      setPendingId(null);
    }
  };

  return (
    <div className="space-y-6">
      {memberships.length === 0 ? (
        <p className="text-sm text-muted">
          There are no invitations for this account. Ask your store owner to invite {email}.
        </p>
      ) : (
        <ul className="divide-y divide-outline-subtle rounded-xl border border-outline">
          {memberships.map((membership) => {
            const id = membership.dispensaryId ?? membership.id;
            const name = membership.dispensaryName ?? membership.displayName;
            const accepted = membership.acceptedAt !== null;
            return (
              <li key={id} className="flex items-center justify-between gap-3 px-4 py-3">
                <div className="min-w-0 space-y-1">
                  <p className="truncate text-sm font-medium text-foreground">{name}</p>
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-muted">{ROLE_LABEL[membership.staffRole]}</span>
                    <Badge tone={accepted ? 'success' : 'warning'}>
                      {accepted ? 'Active' : 'Invitation pending'}
                    </Badge>
                  </div>
                </div>
                {!accepted && (
                  <Button
                    type="button"
                    size="sm"
                    disabled={pendingId !== null}
                    onClick={(): void => {
                      void handleAccept(id);
                    }}
                  >
                    {pendingId === id ? 'Accepting…' : 'Accept'}
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {error !== null && (
        <p
          role="alert"
          className="rounded-lg border border-danger/30 bg-danger-soft px-3 py-2 text-sm text-danger"
        >
          {error}
        </p>
      )}
      <div className="flex items-center justify-between border-t border-outline-subtle pt-4 text-xs text-muted">
        <span>
          Signed in as <span className="font-medium text-secondary">{email}</span>
        </span>
        <button
          type="button"
          className="font-medium text-moss-700 hover:text-moss-800"
          onClick={(): void => {
            void signOut({ redirectTo: '/login' });
          }}
        >
          Sign out
        </button>
      </div>
    </div>
  );
}
