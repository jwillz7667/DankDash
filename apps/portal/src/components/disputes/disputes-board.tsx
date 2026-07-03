'use client';

import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { formatMoney } from '../../lib/analytics/format.js';
import {
  disputeCategoryLabel,
  disputeStatusLabel,
  type DisputeResolution,
  type DisputeStatus,
  type VendorDisputeSummary,
} from '../../lib/api/vendor-disputes.js';
import { Badge, type BadgeTone } from '../ui/badge.js';
import { Button } from '../ui/button.js';
import { Input } from '../ui/input.js';
import type { DisputeActions } from '../../lib/disputes/disputes-actions.js';

export interface DisputesBoardProps {
  readonly disputes: readonly VendorDisputeSummary[];
  readonly actions: DisputeActions;
}

const STATUS_TONE: Readonly<Record<DisputeStatus, BadgeTone>> = {
  open: 'warning',
  resolved_refund: 'success',
  resolved_no_action: 'neutral',
  withdrawn: 'neutral',
};

/**
 * The Disputes queue with an inline resolve dialog. Server-rendered rows are
 * passed in as `disputes`; resolving goes through the injected `actions`
 * (production wires the server action, tests inject a fake) and then refreshes
 * the route so the queue reflects the outcome.
 */
export function DisputesBoard({ disputes, actions }: DisputesBoardProps): ReactNode {
  const router = useRouter();
  const [activeOrderId, setActiveOrderId] = useState<string | null>(null);

  const active = useMemo(
    () => disputes.find((d) => d.orderId === activeOrderId) ?? null,
    [disputes, activeOrderId],
  );

  const onResolved = useCallback(() => {
    setActiveOrderId(null);
    router.refresh();
  }, [router]);

  if (disputes.length === 0) {
    return (
      <div
        role="status"
        className="flex flex-col items-center gap-1.5 rounded-2xl border border-dashed border-outline bg-surface px-6 py-12 text-center"
      >
        <p className="text-sm font-medium text-secondary">No disputes</p>
        <p className="max-w-md text-sm text-muted">
          When a customer reports a problem with a delivered order, it shows up here for you to
          review and resolve.
        </p>
      </div>
    );
  }

  return (
    <>
      <div className="overflow-hidden rounded-2xl border border-outline bg-surface shadow-sm">
        <table className="w-full divide-y divide-outline-subtle text-left text-sm">
          <thead className="bg-surface-muted text-xs font-medium uppercase tracking-wider text-muted">
            <tr>
              <th scope="col" className="px-4 py-3">
                Order
              </th>
              <th scope="col" className="px-4 py-3">
                Reason
              </th>
              <th scope="col" className="px-4 py-3">
                Reported
              </th>
              <th scope="col" className="px-4 py-3">
                Status
              </th>
              <th scope="col" className="px-4 py-3 text-right">
                Order total
              </th>
              <th scope="col" className="px-4 py-3 text-right">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-outline-subtle">
            {disputes.map((dispute) => (
              <tr key={dispute.id} className="align-top hover:bg-surface-muted">
                <td className="px-4 py-3 font-medium text-foreground">{dispute.orderShortCode}</td>
                <td className="max-w-xs px-4 py-3">
                  <div className="font-medium text-secondary">
                    {disputeCategoryLabel(dispute.category)}
                  </div>
                  <p className="mt-0.5 line-clamp-2 text-xs text-muted">{dispute.description}</p>
                </td>
                <td className="px-4 py-3 text-muted">{formatDate(dispute.createdAt)}</td>
                <td className="px-4 py-3">
                  <Badge tone={STATUS_TONE[dispute.status]}>
                    {disputeStatusLabel(dispute.status)}
                  </Badge>
                  {dispute.resolutionNote !== null && dispute.status !== 'open' ? (
                    <p className="mt-1 max-w-xs text-xs text-muted">{dispute.resolutionNote}</p>
                  ) : null}
                </td>
                <td className="px-4 py-3 text-right tabular-nums text-secondary">
                  {formatMoney(dispute.orderTotalCents)}
                </td>
                <td className="px-4 py-3 text-right">
                  {dispute.status === 'open' ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => {
                        setActiveOrderId(dispute.orderId);
                      }}
                    >
                      Resolve
                    </Button>
                  ) : (
                    <span className="text-xs text-muted">—</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {active !== null ? (
        <ResolveDialog
          dispute={active}
          actions={actions}
          onClose={() => {
            setActiveOrderId(null);
          }}
          onResolved={onResolved}
        />
      ) : null}
    </>
  );
}

interface ResolveDialogProps {
  readonly dispute: VendorDisputeSummary;
  readonly actions: DisputeActions;
  readonly onClose: () => void;
  readonly onResolved: () => void;
}

function ResolveDialog({ dispute, actions, onClose, onResolved }: ResolveDialogProps): ReactNode {
  const [resolution, setResolution] = useState<DisputeResolution>('refund');
  // Pre-fill the refund amount with the full order total (in dollars).
  const [amountDollars, setAmountDollars] = useState<string>(
    (dispute.orderTotalCents / 100).toFixed(2),
  );
  const [note, setNote] = useState<string>('');
  const [pending, setPending] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && !pending) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [onClose, pending]);

  const noteRequired = resolution === 'no_action';
  const refundCents = resolution === 'refund' ? dollarsToCents(amountDollars) : null;
  const canSubmit =
    !pending && (noteRequired ? note.trim().length > 0 : refundCents !== null && refundCents > 0);

  const submit = useCallback(async () => {
    if (pending) return;
    setPending(true);
    setError(null);
    try {
      if (resolution === 'refund') {
        const cents = dollarsToCents(amountDollars);
        if (cents === null || cents <= 0) {
          setError('Enter a valid refund amount.');
          setPending(false);
          return;
        }
        await actions.resolve(dispute.orderId, {
          resolution: 'refund',
          refundAmountCents: cents,
          ...(note.trim().length > 0 ? { resolutionNote: note.trim() } : {}),
        });
      } else {
        await actions.resolve(dispute.orderId, {
          resolution: 'no_action',
          resolutionNote: note.trim(),
        });
      }
      onResolved();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not resolve the dispute. Try again.');
      setPending(false);
    }
  }, [actions, amountDollars, dispute.orderId, note, onResolved, pending, resolution]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <button
        type="button"
        aria-label="Close"
        className="absolute inset-0 bg-black/40"
        onClick={() => {
          if (!pending) onClose();
        }}
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="resolve-dispute-title"
        className="relative z-10 w-full max-w-md rounded-2xl border border-outline bg-surface p-6 shadow-lg"
      >
        <h2
          id="resolve-dispute-title"
          className="text-lg font-semibold tracking-tight text-foreground"
        >
          Resolve dispute — {dispute.orderShortCode}
        </h2>
        <p className="mt-1 text-sm text-muted">
          {disputeCategoryLabel(dispute.category)}: {dispute.description}
        </p>

        <fieldset className="mt-4">
          <legend className="text-sm font-medium text-secondary">Resolution</legend>
          <div className="mt-2 flex gap-2">
            <ResolutionOption
              label="Refund"
              selected={resolution === 'refund'}
              onSelect={() => {
                setResolution('refund');
              }}
            />
            <ResolutionOption
              label="No action"
              selected={resolution === 'no_action'}
              onSelect={() => {
                setResolution('no_action');
              }}
            />
          </div>
        </fieldset>

        {resolution === 'refund' ? (
          <label className="mt-4 block">
            <span className="text-sm font-medium text-secondary">Refund amount</span>
            <div className="mt-1 flex items-center gap-2">
              <span className="text-sm text-muted">$</span>
              <Input
                inputMode="decimal"
                value={amountDollars}
                onChange={(e) => {
                  setAmountDollars(e.target.value);
                }}
                aria-label="Refund amount in dollars"
              />
            </div>
            <p className="mt-1 text-xs text-muted">
              Pre-filled with the order total ({formatMoney(dispute.orderTotalCents)}). Adjust for a
              partial refund.
            </p>
          </label>
        ) : null}

        <label className="mt-4 block">
          <span className="text-sm font-medium text-secondary">
            Note{noteRequired ? '' : ' (optional)'}
          </span>
          <textarea
            value={note}
            onChange={(e) => {
              setNote(e.target.value);
            }}
            rows={3}
            maxLength={2000}
            placeholder={
              noteRequired
                ? 'Explain why no refund was issued (required).'
                : 'Optional context for the customer and the audit trail.'
            }
            className="mt-1 w-full rounded-lg border border-outline bg-surface px-3 py-2 text-sm text-foreground placeholder:text-muted focus:border-moss-500 focus:outline-none focus:ring-4 focus:ring-moss-500/15"
          />
        </label>

        {error !== null ? (
          <p role="alert" className="mt-3 rounded-lg bg-danger-soft px-3 py-2 text-sm text-danger">
            {error}
          </p>
        ) : null}

        <div className="mt-5 flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose} disabled={pending}>
            Cancel
          </Button>
          <Button
            variant="primary"
            onClick={() => {
              void submit();
            }}
            disabled={!canSubmit}
          >
            {pending ? 'Resolving…' : resolution === 'refund' ? 'Issue refund' : 'Close dispute'}
          </Button>
        </div>
      </div>
    </div>
  );
}

function ResolutionOption({
  label,
  selected,
  onSelect,
}: {
  readonly label: string;
  readonly selected: boolean;
  readonly onSelect: () => void;
}): ReactNode {
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={onSelect}
      className={
        selected
          ? 'flex-1 rounded-lg border border-moss-500 bg-moss-50 px-3 py-2 text-sm font-medium text-moss-700'
          : 'flex-1 rounded-lg border border-outline bg-surface px-3 py-2 text-sm text-secondary hover:bg-surface-muted'
      }
    >
      {label}
    </button>
  );
}

function dollarsToCents(value: string): number | null {
  const trimmed = value.trim();
  if (trimmed === '') return null;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return Math.round(parsed * 100);
}

function formatDate(iso: string): string {
  return new Date(iso).toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}
