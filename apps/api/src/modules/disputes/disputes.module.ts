/**
 * Disputes feature module — the order-dispute / support loop.
 *
 * Surfaces:
 *   - ConsumerDisputesController (/v1/orders/:id/dispute) — open + read
 *   - VendorDisputesController   (/v1/vendor/disputes, .../dispute/resolve)
 *
 * DisputesService funnels every order-status change through the imported
 * OrderTransitionService (single chokepoint) and delegates refund resolution
 * to the imported RefundsService (the existing refund flow) — it never talks
 * to Aeropay or writes `orders.status` itself.
 *
 * Wiring notes:
 *   - Repositories use the same FactoryProvider-per-request pattern as the
 *     rest of the API; the tx-scoped disputes repo is built by
 *     `disputeScopedReposFactory` inside each transaction.
 *   - OrdersModule (OrderTransitionService), PaymentsModule (RefundsService),
 *     and ListingsModule (VendorContextGuard) are imported for their exports;
 *     Nest exports are not transitive, so each is listed explicitly.
 */
import { OrderDisputesRepository, OrdersRepository, type Database } from '@dankdash/db';
import { Module, type FactoryProvider } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DRIZZLE_DB } from '../../infrastructure/drizzle.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { ListingsModule } from '../listings/listings.module.js';
import { OrderTransitionService } from '../orders/order-transition.service.js';
import { OrdersModule } from '../orders/orders.module.js';
import { PaymentsModule } from '../payments/payments.module.js';
import { RefundsService } from '../payments/refunds.service.js';
import { ConsumerDisputesController } from './consumer-disputes.controller.js';
import {
  DisputesService,
  type DisputeScopedRepos,
  type DisputeScopedReposFactory,
} from './disputes.service.js';
import { VendorDisputesController } from './vendor-disputes.controller.js';

const disputeScopedReposFactory: DisputeScopedReposFactory = (
  db: Database,
): DisputeScopedRepos => ({
  disputes: new OrderDisputesRepository(db),
});

const ordersRepoProvider: FactoryProvider<OrdersRepository> = {
  provide: OrdersRepository,
  inject: [DRIZZLE_DB],
  useFactory: (db: Database): OrdersRepository => new OrdersRepository(db),
};

const disputesRepoProvider: FactoryProvider<OrderDisputesRepository> = {
  provide: OrderDisputesRepository,
  inject: [DRIZZLE_DB],
  useFactory: (db: Database): OrderDisputesRepository => new OrderDisputesRepository(db),
};

const disputesServiceProvider: FactoryProvider<DisputesService> = {
  provide: DisputesService,
  inject: [
    DRIZZLE_DB,
    OrdersRepository,
    OrderDisputesRepository,
    OrderTransitionService,
    RefundsService,
    EventEmitter2,
  ],
  useFactory: (
    db: Database,
    orders: OrdersRepository,
    disputes: OrderDisputesRepository,
    transitions: OrderTransitionService,
    refunds: RefundsService,
    events: EventEmitter2,
  ): DisputesService =>
    new DisputesService(
      db,
      orders,
      disputes,
      disputeScopedReposFactory,
      transitions,
      refunds,
      events,
    ),
};

@Module({
  imports: [AuthModule, ListingsModule, OrdersModule, PaymentsModule],
  controllers: [ConsumerDisputesController, VendorDisputesController],
  providers: [ordersRepoProvider, disputesRepoProvider, disputesServiceProvider],
  exports: [DisputesService],
})
export class DisputesModule {}
