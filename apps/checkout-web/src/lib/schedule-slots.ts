/**
 * Best-effort schedule-slot generation for "deliver later". Pure, no I/O — the
 * server is authoritative and re-validates every slot at checkout (1h–7d ahead
 * AND inside the dispensary's open hours + the MN legal sale window). This only
 * narrows the picker to plausible instants so the UX rarely offers a slot the
 * server will reject.
 *
 * Slots are top-of-hour instants for the customer's "today" and "tomorrow"
 * (America/Chicago calendar), kept to those that are ≥1h and ≤7d ahead and that
 * start inside the 8:00 AM–2:00 AM Central legal band. America/Chicago is always
 * a whole-hour UTC offset (CST −6 / CDT −5), so a UTC top-of-hour is also a
 * Central top-of-hour — we can step in UTC hours and read the Central wall clock
 * off each instant.
 */

export interface ScheduleSlot {
  /** ISO-8601 instant with offset (UTC `Z`) — sent to the API verbatim. */
  readonly iso: string;
  /** Central-time label, e.g. "Today 3:00 PM" / "Tomorrow 10:00 AM". */
  readonly label: string;
}

const HOUR_MS = 60 * 60 * 1000;
const MIN_LEAD_MS = 1 * HOUR_MS;
const MAX_LEAD_MS = 7 * 24 * HOUR_MS;
const TIME_ZONE = 'America/Chicago';

interface CentralParts {
  readonly dateKey: string;
  readonly hour: number;
}

const partsFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  hourCycle: 'h23',
});

const timeFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: TIME_ZONE,
  hour: 'numeric',
  minute: '2-digit',
  hour12: true,
});

function centralParts(date: Date): CentralParts {
  const parts = partsFormatter.formatToParts(date);
  const pick = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((p) => p.type === type)?.value ?? '';
  return {
    dateKey: `${pick('year')}-${pick('month')}-${pick('day')}`,
    hour: Number(pick('hour')),
  };
}

/** A top-of-hour start is inside the 8:00 AM–2:00 AM band (2:00 AM is closing). */
function isInLegalBand(hour: number): boolean {
  return hour >= 8 || hour <= 1;
}

/**
 * Generate the selectable delivery slots as of `now`. Deterministic for a given
 * `now`, so it is unit-testable without faking the system clock.
 */
export function computeScheduleSlots(now: Date): ScheduleSlot[] {
  const nowMs = now.getTime();
  const firstSlotMs = Math.ceil((nowMs + MIN_LEAD_MS) / HOUR_MS) * HOUR_MS;
  const latestMs = nowMs + MAX_LEAD_MS;

  const todayKey = centralParts(now).dateKey;
  const tomorrowKey = centralParts(new Date(nowMs + 24 * HOUR_MS)).dateKey;

  const slots: ScheduleSlot[] = [];
  for (let t = firstSlotMs; t <= latestMs; t += HOUR_MS) {
    const instant = new Date(t);
    const { dateKey, hour } = centralParts(instant);

    const dayLabel = dateKey === todayKey ? 'Today' : dateKey === tomorrowKey ? 'Tomorrow' : null;
    // Instants are monotonically increasing; once we pass tomorrow we are done.
    if (dayLabel === null) break;
    if (!isInLegalBand(hour)) continue;

    slots.push({
      iso: instant.toISOString(),
      label: `${dayLabel} ${timeFormatter.format(instant)}`,
    });
  }
  return slots;
}
