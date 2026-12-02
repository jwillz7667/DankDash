/**
 * /v1/me + /v1/identity/kyc/start HTTP surface.
 *
 *   GET   /v1/me                       — Authenticated. Returns MeResponse
 *                                         (profile + derived flags).
 *   PATCH /v1/me                       — Authenticated. Narrow self-service
 *                                         profile update (firstName, lastName).
 *   POST  /v1/identity/kyc/start       — Authenticated. Creates a Persona
 *                                         inquiry; returns the hosted-flow URL
 *                                         the iOS client opens in
 *                                         SFSafariViewController.
 *   GET   /v1/me/export                — Authenticated. Spec §8.2 data
 *                                         export: the caller's own records as
 *                                         one JSON document. no-store,
 *                                         rate-limited (3/hour/user).
 *   DELETE /v1/me                      — Authenticated. Irreversibly deletes
 *                                         the account: anonymizes PII,
 *                                         revokes + scrubs sessions, scrubs
 *                                         and tombstones addresses + payment
 *                                         methods, deletes push tokens. 409 if
 *                                         an order is still in flight.
 *
 * The webhook lives on a separate controller because the body shape is raw
 * (HMAC verification requires the exact incoming bytes) and the route is
 * @Public — keeping the surfaces split avoids accidental cross-routing of
 * auth requirements.
 */
import { Body, Controller, Delete, Get, Header, Patch, Post } from '@nestjs/common';
import { RateLimit } from '../../common/decorators/rate-limit.decorator.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { AccountDeletionService } from './account-deletion.service.js';
import { DataExportService } from './data-export.service.js';
import {
  UpdateMeRequestDto,
  type AccountDeletionResponse,
  type DataExportResponse,
  type DispensaryMembershipsResponse,
  type KycStartResponse,
  type MeResponse,
} from './dto/index.js';
import { IdentityService } from './identity.service.js';
import type { AuthenticatedUser } from '../auth/guards/auth-types.js';

@Controller()
export class IdentityController {
  constructor(
    private readonly identity: IdentityService,
    private readonly accountDeletion: AccountDeletionService,
    private readonly dataExport: DataExportService,
  ) {}

  @Get('me')
  getMe(@CurrentUser() user: AuthenticatedUser): Promise<MeResponse> {
    return this.identity.getMe(user.userId);
  }

  /**
   * Active staff memberships for the authenticated user — the portal
   * calls this once after login to resolve which `X-Dispensary-Id` to
   * thread on subsequent vendor-scoped requests. Empty array for users
   * with no memberships (e.g. global admin) — the portal handles that
   * as "no dispensary context yet, surface the multi-store picker".
   */
  @Get('me/dispensaries')
  listDispensaries(@CurrentUser() user: AuthenticatedUser): Promise<DispensaryMembershipsResponse> {
    return this.identity.listDispensaries(user.userId);
  }

  @Patch('me')
  updateMe(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: UpdateMeRequestDto,
  ): Promise<MeResponse> {
    return this.identity.updateMe(user.userId, body);
  }

  @Post('identity/kyc/start')
  startKyc(@CurrentUser() user: AuthenticatedUser): Promise<KycStartResponse> {
    return this.identity.startKyc(user.userId);
  }

  /**
   * Spec §8.2 data export. Synchronous: a customer's footprint is small
   * (orders paged 100 at a time inside one read-only snapshot). The body
   * holds the caller's own Restricted data (DOB), so it must never be
   * cached by an intermediary.
   */
  @Get('me/export')
  @Header('Cache-Control', 'no-store')
  @RateLimit({ name: 'me-export', tracker: 'user', limit: 3, windowMs: 60 * 60_000 })
  exportMe(@CurrentUser() user: AuthenticatedUser): Promise<DataExportResponse> {
    return this.dataExport.exportForUser(user.userId);
  }

  @Delete('me')
  deleteMe(@CurrentUser() user: AuthenticatedUser): Promise<AccountDeletionResponse> {
    return this.accountDeletion.deleteAccount(user.userId);
  }
}
