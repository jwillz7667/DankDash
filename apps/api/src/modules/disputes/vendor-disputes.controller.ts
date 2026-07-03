/**
 * Vendor-side dispute surface.
 *
 *   GET  /v1/vendor/disputes                       paginated dispute queue
 *   GET  /v1/vendor/orders/:id/dispute             single dispute + context
 *   POST /v1/vendor/orders/:id/dispute/resolve     resolve (refund | no_action)
 *
 * Guards: VendorContextGuard (X-Dispensary-Id → active staff membership) →
 * RolesGuard. The refund resolution path issues a real Aeropay reverse-ACH
 * through the existing refund flow, so its rate limit matches the refund
 * endpoint's; the read endpoints are permissive.
 */
import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { RateLimit } from '../../common/decorators/rate-limit.decorator.js';
import { Roles } from '../auth/decorators/roles.decorator.js';
import { RolesGuard } from '../auth/guards/roles.guard.js';
import { CurrentDispensary } from '../listings/vendor/current-dispensary.decorator.js';
import { VendorContextGuard } from '../listings/vendor/vendor-context.guard.js';
import { DisputesService } from './disputes.service.js';
import {
  ListVendorDisputesQueryDto,
  ResolveDisputeRequestDto,
  type DisputeEnvelopeResponse,
  type VendorDisputeListResponse,
} from './dto/index.js';
import type { VendorContext } from '../listings/vendor/vendor-context.types.js';

@Controller('vendor')
@UseGuards(VendorContextGuard, RolesGuard)
@Roles('budtender', 'manager', 'owner', 'admin', 'superadmin')
export class VendorDisputesController {
  constructor(private readonly disputes: DisputesService) {}

  @Get('disputes')
  @RateLimit({ name: 'vendor-disputes-list', tracker: 'user', limit: 120, windowMs: 60_000 })
  async list(
    @CurrentDispensary() ctx: VendorContext,
    @Query() query: ListVendorDisputesQueryDto,
  ): Promise<VendorDisputeListResponse> {
    return this.disputes.listForDispensary(ctx.dispensaryId, query);
  }

  @Get('orders/:id/dispute')
  @RateLimit({ name: 'vendor-disputes-get', tracker: 'user', limit: 240, windowMs: 60_000 })
  async get(
    @CurrentDispensary() ctx: VendorContext,
    @Param('id', new ParseUUIDPipe()) orderId: string,
  ): Promise<DisputeEnvelopeResponse> {
    const dispute = await this.disputes.getDisputeForDispensary(ctx.dispensaryId, orderId);
    return { dispute };
  }

  @Post('orders/:id/dispute/resolve')
  @HttpCode(HttpStatus.OK)
  @RateLimit({ name: 'vendor-disputes-resolve', tracker: 'user', limit: 20, windowMs: 60_000 })
  async resolve(
    @CurrentDispensary() ctx: VendorContext,
    @Param('id', new ParseUUIDPipe()) orderId: string,
    @Body() body: ResolveDisputeRequestDto,
  ): Promise<DisputeEnvelopeResponse> {
    const dispute = await this.disputes.resolveDispute(ctx, orderId, body);
    return { dispute };
  }
}
