/**
 * Payload redaction for persisted notifications (audit M-25).
 *
 * The dispatcher sends the real rendering but persists a rendering of the
 * redacted payload, so a secret that the recipient needs (a password reset
 * code) reaches the recipient and never the `notifications` table. Anyone
 * with database read access must not be able to redeem it.
 *
 * Add a field here whenever a template payload carries a credential,
 * one-time code or other secret. The map is typed against
 * `TemplatePayloads`, so a misspelled key or field fails `tsc`.
 */
import type { TemplatePayloads } from './templates/template.js';
import type { NotificationTemplateKey } from './types.js';

export const REDACTED = '[redacted]';

type StringFields<T> = {
  [K in keyof T]: T[K] extends string ? K : never;
}[keyof T];

export const SENSITIVE_PAYLOAD_FIELDS: {
  readonly [K in NotificationTemplateKey]?: ReadonlyArray<StringFields<TemplatePayloads[K]>>;
} = {
  'auth.password_reset': ['code'],
};

/** Returns a copy of `payload` with every sensitive string field replaced by {@link REDACTED}. */
export function redactTemplatePayload<TKey extends NotificationTemplateKey>(
  key: TKey,
  payload: TemplatePayloads[TKey],
): TemplatePayloads[TKey] {
  const fields = SENSITIVE_PAYLOAD_FIELDS[key] as ReadonlyArray<PropertyKey> | undefined;
  if (fields === undefined || fields.length === 0) return payload;
  const copy: Record<PropertyKey, unknown> = { ...payload };
  for (const field of fields) {
    if (field in copy) copy[field] = REDACTED;
  }
  return copy as TemplatePayloads[TKey];
}
