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
 *                                         SFSafariViewController. Rate limited
 *                                         per user: every call opens a paid
 *                                         Persona inquiry (L-7).
 *   POST  /v1/me/dispensaries/:dispensaryId/accept-invite
 *                                       — Authenticated. Accepts the caller's
 *                                         pending staff invite (C-6).
 *
 * GET /v1/me and GET /v1/me/dispensaries are on the MFA-enrollment allowlist
 * (@AllowWithoutMfa) so an unenrolled privileged user can still bootstrap.
 *   DELETE /v1/me                      — Authenticated. Irreversibly deletes
 *                                         the account: anonymizes PII,
 *                                         revokes sessions, soft-deletes
 *                                         addresses + payment methods. 409 if
 *                                         an order is still in flight.
 *
 * The webhook lives on a separate controller because the body shape is raw
 * (HMAC verification requires the exact incoming bytes) and the route is
 * @Public — keeping the surfaces split avoids accidental cross-routing of
 * auth requirements.
 */
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
} from '@nestjs/common';
import { RateLimit } from '../../common/decorators/rate-limit.decorator.js';
import { AllowWithoutMfa } from '../auth/decorators/allow-without-mfa.decorator.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { AccountDeletionService } from './account-deletion.service.js';
import {
  UpdateMeRequestDto,
  type AcceptInviteResponse,
  type AccountDeletionResponse,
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
  ) {}

  @AllowWithoutMfa()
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
  @AllowWithoutMfa()
  @Get('me/dispensaries')
  listDispensaries(@CurrentUser() user: AuthenticatedUser): Promise<DispensaryMembershipsResponse> {
    return this.identity.listDispensaries(user.userId);
  }

  @RateLimit({ name: 'identity-accept-invite', tracker: 'user', limit: 30, windowMs: 60_000 })
  @Post('me/dispensaries/:dispensaryId/accept-invite')
  @HttpCode(HttpStatus.OK)
  acceptInvite(
    @CurrentUser() user: AuthenticatedUser,
    @Param('dispensaryId', new ParseUUIDPipe()) dispensaryId: string,
  ): Promise<AcceptInviteResponse> {
    return this.identity.acceptInvite(user.userId, dispensaryId);
  }

  @Patch('me')
  updateMe(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: UpdateMeRequestDto,
  ): Promise<MeResponse> {
    return this.identity.updateMe(user.userId, body);
  }

  @RateLimit(
    { name: 'identity-kyc-start-burst', tracker: 'user', limit: 3, windowMs: 60_000 },
    { name: 'identity-kyc-start-daily', tracker: 'user', limit: 10, windowMs: 24 * 60 * 60_000 },
  )
  @Post('identity/kyc/start')
  startKyc(@CurrentUser() user: AuthenticatedUser): Promise<KycStartResponse> {
    return this.identity.startKyc(user.userId);
  }

  @Delete('me')
  deleteMe(@CurrentUser() user: AuthenticatedUser): Promise<AccountDeletionResponse> {
    return this.accountDeletion.deleteAccount(user.userId);
  }
}
