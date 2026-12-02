import { describe, expect, it } from 'vitest';
import { assessHandoffIdentity, nameTokens, type DocumentPerson } from './handoff-identity.js';

const RECIPIENT = { firstName: 'Alice', lastName: 'Kim' };

function doc(overrides: Partial<DocumentPerson> = {}): DocumentPerson {
  return { firstName: 'ALICE', lastName: 'KIM', dateOfBirth: '1990-05-17', ...overrides };
}

// 2026-06-15 12:00 America/Chicago (CDT, UTC-5).
const NOON_CHICAGO = new Date('2026-06-15T17:00:00Z');

describe('assessHandoffIdentity', () => {
  it('passes an adult whose document names match the recipient', () => {
    expect(
      assessHandoffIdentity({ document: doc(), recipient: RECIPIENT, decisionAt: NOON_CHICAGO }),
    ).toEqual({ ok: true, dateOfBirth: '1990-05-17' });
  });

  it('fails closed when the decision carries no person block', () => {
    expect(
      assessHandoffIdentity({ document: null, recipient: RECIPIENT, decisionAt: NOON_CHICAGO }),
    ).toEqual({ ok: false, reason: 'person_missing', dateOfBirth: null });
  });

  it.each([null, '', '   '])('fails closed on a missing DOB (%j)', (dateOfBirth) => {
    expect(
      assessHandoffIdentity({
        document: doc({ dateOfBirth }),
        recipient: RECIPIENT,
        decisionAt: NOON_CHICAGO,
      }),
    ).toEqual({ ok: false, reason: 'dob_missing', dateOfBirth: null });
  });

  it.each(['17/05/1990', '1990-02-30', '1990-5-17'])('rejects a malformed DOB (%s)', (value) => {
    expect(
      assessHandoffIdentity({
        document: doc({ dateOfBirth: value }),
        recipient: RECIPIENT,
        decisionAt: NOON_CHICAGO,
      }),
    ).toEqual({ ok: false, reason: 'dob_invalid', dateOfBirth: null });
  });

  it('rejects a DOB in the future', () => {
    expect(
      assessHandoffIdentity({
        document: doc({ dateOfBirth: '2030-01-01' }),
        recipient: RECIPIENT,
        decisionAt: NOON_CHICAGO,
      }),
    ).toEqual({ ok: false, reason: 'dob_invalid', dateOfBirth: '2030-01-01' });
  });

  it('rejects an invalid timezone instead of guessing a calendar date', () => {
    expect(
      assessHandoffIdentity({
        document: doc(),
        recipient: RECIPIENT,
        decisionAt: NOON_CHICAGO,
        timezone: 'Not/AZone',
      }),
    ).toEqual({ ok: false, reason: 'dob_invalid', dateOfBirth: '1990-05-17' });
  });

  it('rejects someone who turns 21 tomorrow and accepts them on the birthday', () => {
    const underage = assessHandoffIdentity({
      document: doc({ dateOfBirth: '2005-06-16' }),
      recipient: RECIPIENT,
      decisionAt: NOON_CHICAGO,
    });
    expect(underage).toEqual({ ok: false, reason: 'underage', dateOfBirth: '2005-06-16' });

    const birthday = assessHandoffIdentity({
      document: doc({ dateOfBirth: '2005-06-15' }),
      recipient: RECIPIENT,
      decisionAt: NOON_CHICAGO,
    });
    expect(birthday.ok).toBe(true);
  });

  it('uses the America/Chicago calendar date, not UTC', () => {
    // 2026-06-16 03:00 UTC is still 2026-06-15 22:00 in Chicago — the
    // 21st birthday on 06-16 has NOT arrived locally yet.
    const lateEvening = new Date('2026-06-16T03:00:00Z');
    expect(
      assessHandoffIdentity({
        document: doc({ dateOfBirth: '2005-06-16' }),
        recipient: RECIPIENT,
        decisionAt: lateEvening,
      }),
    ).toMatchObject({ ok: false, reason: 'underage' });
  });

  it('treats a Feb 29 birthday as reached on Mar 1 in a non-leap year', () => {
    // Born 2004-02-29 → turns 21 in 2025, which has no Feb 29.
    const leapling = doc({ dateOfBirth: '2004-02-29' });
    expect(
      assessHandoffIdentity({
        document: leapling,
        recipient: RECIPIENT,
        decisionAt: new Date('2025-02-28T18:00:00Z'),
      }),
    ).toMatchObject({ ok: false, reason: 'underage' });
    expect(
      assessHandoffIdentity({
        document: leapling,
        recipient: RECIPIENT,
        decisionAt: new Date('2025-03-01T18:00:00Z'),
      }).ok,
    ).toBe(true);
  });

  it('fails closed when the document names are missing', () => {
    expect(
      assessHandoffIdentity({
        document: doc({ lastName: null }),
        recipient: RECIPIENT,
        decisionAt: NOON_CHICAGO,
      }),
    ).toEqual({ ok: false, reason: 'document_name_missing', dateOfBirth: '1990-05-17' });
    expect(
      assessHandoffIdentity({
        document: doc({ firstName: ' ' }),
        recipient: RECIPIENT,
        decisionAt: NOON_CHICAGO,
      }),
    ).toMatchObject({ ok: false, reason: 'document_name_missing' });
  });

  it('fails closed when the recipient has no name on file', () => {
    expect(
      assessHandoffIdentity({
        document: doc(),
        recipient: { firstName: 'Alice', lastName: null },
        decisionAt: NOON_CHICAGO,
      }),
    ).toEqual({ ok: false, reason: 'recipient_name_missing', dateOfBirth: '1990-05-17' });
  });

  it('rejects a different person (the driver scanning their own license)', () => {
    expect(
      assessHandoffIdentity({
        document: doc({ firstName: 'DEREK', lastName: 'OLSON' }),
        recipient: RECIPIENT,
        decisionAt: NOON_CHICAGO,
      }),
    ).toEqual({ ok: false, reason: 'name_mismatch', dateOfBirth: '1990-05-17' });
    expect(
      assessHandoffIdentity({
        document: doc({ firstName: 'ALICIA' }),
        recipient: RECIPIENT,
        decisionAt: NOON_CHICAGO,
      }),
    ).toMatchObject({ ok: false, reason: 'name_mismatch' });
  });

  it('normalises case, diacritics, punctuation, spacing and middle names', () => {
    expect(
      assessHandoffIdentity({
        document: doc({ firstName: 'JOSÉ MIGUEL', lastName: "O'BRIEN-DE LA CRUZ" }),
        recipient: { firstName: 'jose', lastName: 'OBrien De La Cruz' },
        decisionAt: NOON_CHICAGO,
      }).ok,
    ).toBe(true);
  });
});

describe('nameTokens', () => {
  it('splits and folds names', () => {
    expect(nameTokens('  Zoë   Ann-Marie ')).toEqual(['zoe', 'ann', 'marie']);
    expect(nameTokens(null)).toEqual([]);
  });
});
