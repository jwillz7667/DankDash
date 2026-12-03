/**
 * Raised by a vendor server action when the session has no active
 * dispensary. One class shared by every actions-errors module so an
 * `instanceof` check works whichever module raised it (audit L-24: errors
 * extend DomainError, never Error directly).
 */
import { DomainError } from '@dankdash/types';

export class NoDispensaryContextError extends DomainError {
  public readonly code = 'NO_DISPENSARY_CONTEXT' as const;
  public readonly statusCode = 403;

  constructor() {
    super('No active dispensary on the current session.');
    // Explicit: minified client bundles can mangle constructor.name.
    this.name = 'NoDispensaryContextError';
  }
}

export function isNoDispensaryContextError(error: unknown): error is NoDispensaryContextError {
  return error instanceof NoDispensaryContextError;
}
