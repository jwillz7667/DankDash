/**
 * Server-side assessment of a door ID scan (audit 2026-12-02 C-4).
 *
 * Veriff proves the document is authentic and that the face matches it.
 * It does NOT, by itself, prove the person at the door may legally receive
 * cannabis from this order: spec §5.2 requires age ≥ 21 and that the ID
 * matches the order recipient. Nothing in Veriff's dashboard configuration
 * is visible to (or asserted by) this codebase, so the API re-derives both
 * facts from the decision payload and fails closed on anything missing.
 *
 *   - Age: the document DOB must make the holder at least
 *     `MN_MINIMUM_AGE_YEARS` on the America/Chicago calendar date of the
 *     decision instant. A Feb 29 birthday turns the age on Mar 1 in a
 *     non-leap year (the later of the two candidate days — strictest).
 *   - Name: strict match (the spec default). Case, diacritics, punctuation
 *     and spacing are normalised away; the document's first given name
 *     must equal the customer's first given name, and the surnames must be
 *     equal once spaces / hyphens / apostrophes are removed. Middle names
 *     on the document are ignored.
 *
 * Pure: no I/O, no clock. The caller passes the decision instant.
 */
import { MN_DEFAULT_TIMEZONE, MN_MINIMUM_AGE_YEARS } from '@dankdash/compliance';
import { DateTime } from 'luxon';

/** Person fields Veriff reports from the scanned document. */
export interface DocumentPerson {
  readonly firstName: string | null;
  readonly lastName: string | null;
  /** `YYYY-MM-DD` as printed on the document. */
  readonly dateOfBirth: string | null;
}

export interface OrderRecipient {
  readonly firstName: string | null;
  readonly lastName: string | null;
}

export type HandoffIdentityFailure =
  | 'person_missing'
  | 'dob_missing'
  | 'dob_invalid'
  | 'underage'
  | 'document_name_missing'
  | 'recipient_name_missing'
  | 'name_mismatch';

export type HandoffIdentityAssessment =
  | { readonly ok: true; readonly dateOfBirth: string }
  | {
      readonly ok: false;
      readonly reason: HandoffIdentityFailure;
      /** The parsed document DOB when one was readable, for the audit row. */
      readonly dateOfBirth: string | null;
    };

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function assessHandoffIdentity(input: {
  readonly document: DocumentPerson | null;
  readonly recipient: OrderRecipient;
  readonly decisionAt: Date;
  readonly timezone?: string;
}): HandoffIdentityAssessment {
  const { document, recipient, decisionAt } = input;
  if (document === null) return { ok: false, reason: 'person_missing', dateOfBirth: null };

  if (document.dateOfBirth === null || document.dateOfBirth.trim().length === 0) {
    return { ok: false, reason: 'dob_missing', dateOfBirth: null };
  }
  const dob = parseIsoDate(document.dateOfBirth.trim());
  if (dob === null) return { ok: false, reason: 'dob_invalid', dateOfBirth: null };

  const zone = input.timezone ?? MN_DEFAULT_TIMEZONE;
  const localDate = DateTime.fromJSDate(decisionAt, { zone });
  if (!localDate.isValid) return { ok: false, reason: 'dob_invalid', dateOfBirth: dob.iso };
  const today = localDate.toISODate();
  if (dob.iso > today) {
    return { ok: false, reason: 'dob_invalid', dateOfBirth: dob.iso };
  }
  if (today < legalAgeDate(dob, MN_MINIMUM_AGE_YEARS)) {
    return { ok: false, reason: 'underage', dateOfBirth: dob.iso };
  }

  const docFirst = firstToken(document.firstName);
  const docLast = joinedTokens(document.lastName);
  if (docFirst === null || docLast === null) {
    return { ok: false, reason: 'document_name_missing', dateOfBirth: dob.iso };
  }
  const recipientFirst = firstToken(recipient.firstName);
  const recipientLast = joinedTokens(recipient.lastName);
  if (recipientFirst === null || recipientLast === null) {
    return { ok: false, reason: 'recipient_name_missing', dateOfBirth: dob.iso };
  }
  if (docFirst !== recipientFirst || docLast !== recipientLast) {
    return { ok: false, reason: 'name_mismatch', dateOfBirth: dob.iso };
  }
  return { ok: true, dateOfBirth: dob.iso };
}

interface ParsedDate {
  readonly iso: string;
  readonly year: number;
  readonly month: number;
  readonly day: number;
}

function parseIsoDate(value: string): ParsedDate | null {
  const match = ISO_DATE.exec(value);
  if (match === null) return null;
  const parsed = DateTime.fromISO(value, { zone: 'UTC' });
  if (!parsed.isValid) return null;
  return { iso: value, year: parsed.year, month: parsed.month, day: parsed.day };
}

/** The calendar date (`YYYY-MM-DD`) on which someone born on `dob` turns `years`. */
function legalAgeDate(dob: ParsedDate, years: number): string {
  const year = dob.year + years;
  const candidate = DateTime.fromObject({ year, month: dob.month, day: dob.day }, { zone: 'UTC' });
  const date = candidate.isValid
    ? candidate
    : // Feb 29 in a non-leap year: the birthday has not happened until Mar 1.
      DateTime.fromObject({ year, month: 3, day: 1 }, { zone: 'UTC' });
  return date.toFormat('yyyy-MM-dd');
}

/** Lowercase, strip diacritics, drop apostrophes, split on anything non-letter. */
export function nameTokens(value: string | null): readonly string[] {
  if (value === null) return [];
  return value
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/['’`]/g, '')
    .split(/[^\p{L}]+/u)
    .filter((token) => token.length > 0);
}

function firstToken(value: string | null): string | null {
  return nameTokens(value)[0] ?? null;
}

function joinedTokens(value: string | null): string | null {
  const tokens = nameTokens(value);
  return tokens.length === 0 ? null : tokens.join('');
}
