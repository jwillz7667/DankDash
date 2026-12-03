/**
 * Error types for the vendor-settings server actions. Same separation
 * as `lib/staff/actions-errors.ts` — Next.js 15 server-action files
 * (`'use server'`) restrict top-level exports to async functions, so
 * non-function exports live here.
 */

export {
  NoDispensaryContextError,
  isNoDispensaryContextError,
} from '../session/no-dispensary-context-error.js';
