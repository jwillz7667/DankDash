/**
 * Shared guard for vendor server actions (L-8).
 *
 * Every vendor server action:
 *   1. parses its arguments with a Zod schema (`parseActionInput`), and
 *   2. obtains its API client through `vendorActionClient`, which fails
 *      closed on half-authenticated sessions (via `buildServerApiClient`),
 *      requires an active dispensary, and, for sensitive actions, requires
 *      a `manager` / `owner` staff role at that dispensary.
 *
 * The staff-role rule mirrors the API's `@Roles` on the vendor
 * controllers (payouts, promotions, settings, staff are manager+), with
 * platform admins keeping access as the API grants them. The API remains
 * authoritative; this check stops a budtender's browser from even reaching
 * those endpoints through the portal and gives a typed, immediate error.
 *
 * Kept out of the `'use server'` files because those may only export
 * async functions.
 */
import { DomainError, type ErrorDetails } from '@dankdash/types';
import { type z } from 'zod';
import { type ApiClient } from '../api/client.js';
import { buildServerApiClient, type ServerApiContext } from '../api/server-client.js';
import { type StaffRole, type UserRole } from '../api/types.js';

export class ActionInputInvalidError extends DomainError {
  public readonly code = 'VALIDATION_FAILED';
  public readonly statusCode = 422;

  constructor(details: ErrorDetails = {}) {
    super('server action input is invalid', details);
  }
}

export class StaffRoleForbiddenError extends DomainError {
  public readonly code = 'STAFF_ROLE_FORBIDDEN';
  public readonly statusCode = 403;

  constructor(details: ErrorDetails = {}) {
    super('your role at this dispensary does not allow this action', details);
  }
}

/** Staff roles allowed on manager-gated vendor surfaces. */
export const MANAGER_STAFF_ROLES: readonly StaffRole[] = ['manager', 'owner'];

const PLATFORM_ADMIN_ROLES: ReadonlySet<UserRole> = new Set<UserRole>(['admin', 'superadmin']);

export interface VendorActionOptions {
  /** When set, the caller's staff role at the active dispensary must be one of these. */
  readonly staffRoles?: readonly StaffRole[];
  /** Raised when there is no usable session or active dispensary. */
  readonly noContextError: () => Error;
  /** Test seam. */
  readonly buildContext?: () => Promise<ServerApiContext | null>;
}

export async function vendorActionClient(options: VendorActionOptions): Promise<ApiClient> {
  const ctx = await (options.buildContext ?? buildServerApiClient)();
  if (ctx?.dispensary == null) {
    throw options.noContextError();
  }
  const allowed = options.staffRoles;
  if (
    allowed !== undefined &&
    !allowed.includes(ctx.dispensary.staffRole) &&
    !PLATFORM_ADMIN_ROLES.has(ctx.user.role)
  ) {
    throw new StaffRoleForbiddenError({
      staffRole: ctx.dispensary.staffRole,
      required: [...allowed],
    });
  }
  return ctx.client;
}

export function parseActionInput<T>(schema: z.ZodType<T>, value: unknown, field: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new ActionInputInvalidError({
      field,
      issues: parsed.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    });
  }
  return parsed.data;
}
