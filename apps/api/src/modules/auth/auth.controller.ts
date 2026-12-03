/**
 * /v1/auth/* HTTP surface.
 *
 *   POST /v1/auth/register      — Public. Creates a new customer (pending_kyc)
 *                                  and mints a session.
 *   POST /v1/auth/login         — Public. Returns either a token pair or
 *                                  `{ status: 'mfa_required' }` per the
 *                                  discriminated-union LoginResponse.
 *   POST /v1/auth/refresh       — Public. Rotates the refresh token; reuse
 *                                  detection cascades family revocation.
 *   POST /v1/auth/logout        — Authenticated. Revokes the presented
 *                                  refresh token's session family; access
 *                                  tokens for it stop working. 204.
 *   POST /v1/auth/mfa/setup     — Authenticated. Body { currentPassword }.
 *                                  Server generates + stores a pending
 *                                  secret (10 min); returns it once.
 *   POST /v1/auth/mfa/confirm   — Authenticated. Body { code }. Activates the
 *                                  pending secret; 200 { user, tokens } with
 *                                  amr ['pwd','otp'].
 *   POST /v1/auth/mfa/verify    — Authenticated. Stateless step-up code
 *                                  check (code is consumed, no replay).
 *   POST /v1/auth/mfa/disable   — Authenticated. Body { code,
 *                                  currentPassword }; revokes all sessions.
 *   POST /v1/auth/socket-ticket — Authenticated. 60s realtime handshake JWT.
 *   POST /v1/auth/checkout-handoff — Authenticated (customer). Mints the
 *                                  Apple §10.4 single-shot token that the
 *                                  iOS client carries into Safari for
 *                                  checkout-web. Body `{ cartId,
 *                                  deliveryAddressId }`; the server validates
 *                                  both belong to the caller before signing.
 *
 * Public routes carry @Public; everything else inherits the global
 * JwtAuthGuard. The MFA routes do not need @Roles — any authenticated user
 * may manage their own MFA. setup / confirm / logout carry @AllowWithoutMfa
 * so a privileged user who has not enrolled yet can reach them (H-15). checkout-handoff is restricted to customers
 * (drivers/managers have no cart to hand off).
 */
import { Body, Controller, HttpCode, HttpStatus, Post, Req, UseGuards } from '@nestjs/common';
import { Public } from '../../common/decorators/public.decorator.js';
import { RateLimit } from '../../common/decorators/rate-limit.decorator.js';
import { AMR_PASSWORD } from './auth-methods.js';
import { AuthService, type AuthRequestContext } from './auth.service.js';
import { AllowWithoutMfa } from './decorators/allow-without-mfa.decorator.js';
import { CurrentUser } from './decorators/current-user.decorator.js';
import { Roles } from './decorators/roles.decorator.js';
import {
  CheckoutHandoffExchangeRequestDto,
  CheckoutHandoffRequestDto,
  LoginRequestDto,
  LogoutRequestDto,
  MfaConfirmRequestDto,
  MfaDisableRequestDto,
  MfaSetupRequestDto,
  MfaVerifyRequestDto,
  RefreshRequestDto,
  RegisterRequestDto,
  type CheckoutHandoffExchangeResponse,
  type CheckoutHandoffResponse,
  type LoginResponse,
  type MfaConfirmResponse,
  type MfaSetupResponse,
  type RefreshResponse,
  type RegisterResponse,
  type SocketTicketResponse,
} from './dto/index.js';
import { RolesGuard } from './guards/roles.guard.js';
import { CheckoutHandoffService } from './handoff/checkout-handoff.service.js';
import type { AuthenticatedUser } from './guards/auth-types.js';
import type { FastifyRequest } from 'fastify';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly checkoutHandoff: CheckoutHandoffService,
  ) {}

  @Public()
  @RateLimit({ name: 'auth-register-ip', tracker: 'ip', limit: 3, windowMs: HOUR_MS })
  @Post('register')
  @HttpCode(HttpStatus.CREATED)
  register(
    @Body() body: RegisterRequestDto,
    @Req() req: FastifyRequest,
  ): Promise<RegisterResponse> {
    return this.auth.register(body, requestContext(req));
  }

  @Public()
  @RateLimit(
    { name: 'auth-login-ip', tracker: 'ip', limit: 5, windowMs: MINUTE_MS },
    { name: 'auth-login-email', tracker: 'email-from-body', limit: 10, windowMs: HOUR_MS },
  )
  @Post('login')
  @HttpCode(HttpStatus.OK)
  login(@Body() body: LoginRequestDto, @Req() req: FastifyRequest): Promise<LoginResponse> {
    return this.auth.login(body, requestContext(req));
  }

  @Public()
  @RateLimit({
    name: 'auth-refresh',
    tracker: 'refresh-from-body',
    limit: 60,
    windowMs: MINUTE_MS,
  })
  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  refresh(@Body() body: RefreshRequestDto, @Req() req: FastifyRequest): Promise<RefreshResponse> {
    return this.auth.refreshTokens(body.refreshToken, requestContext(req));
  }

  @AllowWithoutMfa()
  @RateLimit({ name: 'auth-default-user', tracker: 'user', limit: 120, windowMs: MINUTE_MS })
  @Post('logout')
  @HttpCode(HttpStatus.NO_CONTENT)
  async logout(@Body() body: LogoutRequestDto): Promise<void> {
    await this.auth.logout(body.refreshToken);
  }

  @AllowWithoutMfa()
  @RateLimit({ name: 'auth-mfa-user', tracker: 'user', limit: 10, windowMs: MINUTE_MS })
  @Post('mfa/setup')
  @HttpCode(HttpStatus.OK)
  mfaSetup(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: MfaSetupRequestDto,
  ): Promise<MfaSetupResponse> {
    return this.auth.startMfaEnrollment(user.userId, body.currentPassword);
  }

  @AllowWithoutMfa()
  @RateLimit({ name: 'auth-mfa-user', tracker: 'user', limit: 10, windowMs: MINUTE_MS })
  @Post('mfa/confirm')
  @HttpCode(HttpStatus.OK)
  mfaConfirm(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: MfaConfirmRequestDto,
    @Req() req: FastifyRequest,
  ): Promise<MfaConfirmResponse> {
    return this.auth.confirmMfaEnrollment(user, body.code, requestContext(req));
  }

  @RateLimit({ name: 'auth-mfa-user', tracker: 'user', limit: 10, windowMs: MINUTE_MS })
  @Post('mfa/verify')
  @HttpCode(HttpStatus.NO_CONTENT)
  async mfaVerify(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: MfaVerifyRequestDto,
  ): Promise<void> {
    await this.auth.verifyMfaCode(user.userId, body.code);
  }

  @RateLimit({ name: 'auth-mfa-user', tracker: 'user', limit: 10, windowMs: MINUTE_MS })
  @Post('mfa/disable')
  @HttpCode(HttpStatus.NO_CONTENT)
  async mfaDisable(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: MfaDisableRequestDto,
  ): Promise<void> {
    await this.auth.disableMfa(user.userId, body.code, body.currentPassword);
  }

  /**
   * Realtime handshake ticket (contracts doc). Not MFA-exempt: a privileged
   * principal must hold an ['pwd','otp'] token to open a socket.
   */
  @RateLimit({ name: 'auth-socket-ticket', tracker: 'user', limit: 30, windowMs: MINUTE_MS })
  @Post('socket-ticket')
  @HttpCode(HttpStatus.OK)
  socketTicket(@CurrentUser() user: AuthenticatedUser): SocketTicketResponse {
    return this.auth.issueSocketTicket(user);
  }

  @UseGuards(RolesGuard)
  @Roles('customer', 'admin', 'superadmin')
  @RateLimit({
    name: 'auth-checkout-handoff',
    tracker: 'user',
    limit: 30,
    windowMs: MINUTE_MS,
  })
  @Post('checkout-handoff')
  @HttpCode(HttpStatus.CREATED)
  issueCheckoutHandoff(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: CheckoutHandoffRequestDto,
  ): Promise<CheckoutHandoffResponse> {
    // The checkout session inherits this session's amr (H-15).
    return this.checkoutHandoff.issue(
      user.userId,
      body.cartId,
      body.deliveryAddressId,
      user.amr ?? AMR_PASSWORD,
      body.driverTipCents,
    );
  }

  /**
   * Apple §10.4 checkout-web exchange. `@Public`: the single-shot hand-off
   * token IS the credential — `consume` verifies + atomically claims its
   * `jti` (second exchange → 401 TOKEN_REVOKED) before a session is minted.
   * Rate-limited per-IP because it is unauthenticated; a real flow exchanges
   * exactly once per checkout.
   */
  @Public()
  @RateLimit({ name: 'auth-handoff-exchange-ip', tracker: 'ip', limit: 30, windowMs: MINUTE_MS })
  @Post('checkout-handoff/exchange')
  @HttpCode(HttpStatus.OK)
  async exchangeCheckoutHandoff(
    @Body() body: CheckoutHandoffExchangeRequestDto,
  ): Promise<CheckoutHandoffExchangeResponse> {
    const claims = await this.checkoutHandoff.consume(body.handoff);
    const session = await this.auth.issueCheckoutSession(claims.userId, claims.amr);
    return {
      accessToken: session.accessToken,
      tokenType: 'Bearer',
      expiresInSeconds: session.expiresInSeconds,
      cartId: claims.cartId,
      deliveryAddressId: claims.deliveryAddressId,
      driverTipCents: claims.driverTipCents,
      userId: claims.userId,
    };
  }
}

function requestContext(req: FastifyRequest): AuthRequestContext {
  const ua = req.headers['user-agent'];
  return {
    ...(typeof req.ip === 'string' && req.ip.length > 0 ? { ipAddress: req.ip } : {}),
    ...(typeof ua === 'string' && ua.length > 0 ? { userAgent: ua } : {}),
  };
}
