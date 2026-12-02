'use client';

import { useState } from 'react';
import { type ReactNode } from 'react';
import { useFormStatus } from 'react-dom';
import {
  formatCents,
  isValidTipCents,
  MAX_DELIVERY_INSTRUCTIONS,
  tipDollarsToCents,
  TIP_PRESETS_CENTS,
} from '@/lib/format';
import { computeScheduleSlots } from '@/lib/schedule-slots';

function SubmitButton({ totalCents }: { totalCents: number }): ReactNode {
  const { pending } = useFormStatus();
  return (
    <button type="submit" className="btn btn-primary" disabled={pending}>
      {pending ? 'Placing order…' : `Place order · ${formatCents(totalCents)}`}
    </button>
  );
}

/**
 * Tip selection + delivery note + submit. The driver tip is mandatory ($2
 * floor) and pre-paid; the selected value rides through a hidden field as
 * integer cents and the server re-validates it. The displayed total is the
 * items subtotal plus tip — taxes and delivery are added server-side at
 * checkout, called out in the page fineprint.
 *
 * `initialTipCents` is the tip the customer already picked in the app,
 * carried through the hand-off (M-31). It is pre-selected (as a preset when
 * it matches one, otherwise as a custom amount) so the web total matches what
 * the app showed; an absent or out-of-range value falls back to the default.
 */
export function initialTipState(initialTipCents: number | null | undefined): {
  tipCents: number;
  customDollars: string;
} {
  const fallback = TIP_PRESETS_CENTS[1] ?? 500;
  if (initialTipCents === null || initialTipCents === undefined) {
    return { tipCents: fallback, customDollars: '' };
  }
  if (!isValidTipCents(initialTipCents)) return { tipCents: fallback, customDollars: '' };
  if (TIP_PRESETS_CENTS.includes(initialTipCents)) {
    return { tipCents: initialTipCents, customDollars: '' };
  }
  return { tipCents: initialTipCents, customDollars: (initialTipCents / 100).toFixed(2) };
}

export function ReviewForm({
  subtotalCents,
  promoCode,
  discountCents,
  initialTipCents,
  action,
}: {
  subtotalCents: number;
  promoCode: string | null;
  discountCents: number;
  initialTipCents?: number | null;
  action: (formData: FormData) => void | Promise<void>;
}): ReactNode {
  const [initialTip] = useState(() => initialTipState(initialTipCents));
  const [tipCents, setTipCents] = useState<number>(initialTip.tipCents);
  const [customDollars, setCustomDollars] = useState<string>(initialTip.customDollars);
  // Computed once at mount against the client clock; the server re-validates.
  const [slots] = useState(() => computeScheduleSlots(new Date()));
  const [isScheduled, setIsScheduled] = useState<boolean>(false);
  const [slotIso, setSlotIso] = useState<string>(slots[0]?.iso ?? '');

  function selectPreset(cents: number): void {
    setTipCents(cents);
    setCustomDollars('');
  }

  function onCustom(value: string): void {
    setCustomDollars(value);
    const dollars = Number(value);
    if (value.length > 0 && Number.isFinite(dollars)) {
      setTipCents(tipDollarsToCents(dollars));
    }
  }

  const isCustom = customDollars.length > 0;
  const hasSlots = slots.length > 0;
  const scheduledForValue = isScheduled && slotIso.length > 0 ? slotIso : '';

  return (
    <form action={action} className="card">
      <h2>Delivery time</h2>
      <div className="timing" role="radiogroup" aria-label="Delivery time">
        <label>
          <input
            type="radio"
            name="deliveryTiming"
            value="asap"
            checked={!isScheduled}
            onChange={() => {
              setIsScheduled(false);
            }}
          />
          Deliver ASAP
        </label>
        <label>
          <input
            type="radio"
            name="deliveryTiming"
            value="scheduled"
            checked={isScheduled}
            disabled={!hasSlots}
            onChange={() => {
              setIsScheduled(true);
            }}
          />
          Schedule for later
        </label>
      </div>

      {isScheduled && hasSlots ? (
        <>
          <label htmlFor="scheduled-slot">Delivery time slot</label>
          <select
            id="scheduled-slot"
            value={slotIso}
            onChange={(e) => {
              setSlotIso(e.target.value);
            }}
          >
            {slots.map((slot) => (
              <option key={slot.iso} value={slot.iso}>
                {slot.label}
              </option>
            ))}
          </select>
        </>
      ) : null}

      <input type="hidden" name="scheduledFor" value={scheduledForValue} />

      <h2>Driver tip</h2>
      <div className="tips" role="group" aria-label="Driver tip">
        {TIP_PRESETS_CENTS.map((cents) => (
          <button
            key={cents}
            type="button"
            className="tip-btn"
            aria-pressed={!isCustom && tipCents === cents}
            onClick={() => {
              selectPreset(cents);
            }}
          >
            {formatCents(cents)}
          </button>
        ))}
      </div>

      <label htmlFor="custom-tip">Custom tip (USD)</label>
      <input
        id="custom-tip"
        type="number"
        inputMode="decimal"
        min="2"
        step="0.50"
        placeholder="e.g. 8.00"
        value={customDollars}
        onChange={(e) => {
          onCustom(e.target.value);
        }}
      />

      <label htmlFor="instructions">Delivery instructions (optional)</label>
      <textarea
        id="instructions"
        name="deliveryInstructions"
        maxLength={MAX_DELIVERY_INSTRUCTIONS}
        placeholder="Gate code, building entrance, where to meet…"
      />

      <input type="hidden" name="driverTipCents" value={tipCents} />

      <div className="row" style={{ marginTop: 8 }}>
        <span className="muted">Subtotal</span>
        <span className="mono muted">{formatCents(subtotalCents)}</span>
      </div>
      {discountCents > 0 && (
        <div className="row">
          <span className="muted">Discount{promoCode !== null ? ` (${promoCode})` : ''}</span>
          <span className="mono muted">−{formatCents(discountCents)}</span>
        </div>
      )}
      <div className="row" style={{ marginBottom: 12 }}>
        <span className="muted">Driver tip</span>
        <span className="mono muted">{formatCents(tipCents)}</span>
      </div>

      <SubmitButton totalCents={subtotalCents - discountCents + tipCents} />
    </form>
  );
}
