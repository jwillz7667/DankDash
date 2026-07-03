/**
 * /v1/orders/:id/dispute — customer-side order dispute surface.
 *
 *   POST /v1/orders/:id/dispute   open a dispute on a delivered order
 *   GET  /v1/orders/:id/dispute   read the order's dispute (if any)
 *
 * Sibling to CustomerOrdersController (same `orders` prefix, same roles
 * allow-list): the customer owns the action, an admin is permitted for
 * support tooling. Opening a dispute funnels the `DISPUTE_OPENED` order
 * transition through OrderTransitionService inside the same tx that creates
 * the dispute row — see DisputesService.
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
  UseGuards,
} from '@nestjs/common';
import { RateLimit } from '../../common/decorators/rate-limit.decorator.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { Roles } from '../auth/decorators/roles.decorator.js';
import { RolesGuard } from '../auth/guards/roles.guard.js';
import { DisputesService } from './disputes.service.js';
import { OpenDisputeRequestDto, type DisputeEnvelopeResponse } from './dto/index.js';
import type { AuthenticatedUser } from '../auth/guards/auth-types.js';

@Controller('orders')
@UseGuards(RolesGuard)
@Roles('customer', 'admin', 'superadmin')
export class ConsumerDisputesController {
  constructor(private readonly disputes: DisputesService) {}

  @Post(':id/dispute')
  @HttpCode(HttpStatus.CREATED)
  @RateLimit({ name: 'orders-dispute-open', tracker: 'user', limit: 10, windowMs: 60_000 })
  async open(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) orderId: string,
    @Body() body: OpenDisputeRequestDto,
  ): Promise<DisputeEnvelopeResponse> {
    const dispute = await this.disputes.openDispute(user.userId, orderId, body);
    return { dispute };
  }

  @Get(':id/dispute')
  @RateLimit({ name: 'orders-dispute-get', tracker: 'user', limit: 120, windowMs: 60_000 })
  async get(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) orderId: string,
  ): Promise<DisputeEnvelopeResponse> {
    const dispute = await this.disputes.getDisputeForUser(user.userId, orderId);
    return { dispute };
  }
}
