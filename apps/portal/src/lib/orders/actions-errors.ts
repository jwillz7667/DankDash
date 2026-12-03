/**
 * Error types for the vendor-orders server actions. Co-located with
 * `actions.ts` would be cleaner, but Next.js 15 server-action files
 * (`'use server'`) restrict top-level exports to async functions —
 * exporting a class from that file is a build error.
 */

export {
  NoDispensaryContextError,
  isNoDispensaryContextError,
} from '../session/no-dispensary-context-error.js';
