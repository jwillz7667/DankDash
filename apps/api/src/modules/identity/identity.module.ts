/**
 * Identity feature module — composes IdentityService over the shared
 * UsersRepository (provided by AuthModule's MfaModule) and PersonaService
 * (provided by PersonaModule), and mounts the user-facing controller, the
 * addresses CRUD surface, and the Persona webhook controller.
 *
 * IdentityModule deliberately imports AuthModule (not MfaModule directly)
 * so the global JwtAuthGuard + decorators remain the only auth surface a
 * feature module touches. AuthModule re-exports UsersRepository through
 * MfaModule, which keeps the repo a true singleton across the app.
 *
 * AddressesService uses the FactoryProvider + scoped-repos closure pattern
 * (CartModule + OrdersModule) — the DI container supplies the singleton
 * Database, the factory closes over the repo constructor so a future
 * transactional wrapper can hand in a tx-bound Database and get the same
 * repo keyed to the transaction. IdentityService keeps the direct-inject
 * pattern because UsersRepository is already a true singleton in this
 * module graph.
 */
import {
  AgeVerificationsRepository,
  DispensariesRepository,
  DispensaryStaffRepository,
  DriversRepository,
  FavoritesRepository,
  NotificationPreferencesRepository,
  OrderDisputesRepository,
  OrderItemsRepository,
  OrdersRepository,
  PasswordResetTokensRepository,
  PaymentMethodsRepository,
  PaymentTransactionsRepository,
  PushTokensRepository,
  SessionsRepository,
  UserAddressesRepository,
  UserIdDocumentsRepository,
  UsersRepository,
  WebhookEventsProcessedRepository,
  type Database,
} from '@dankdash/db';
import { Module, type FactoryProvider } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DRIZZLE_DB } from '../../infrastructure/drizzle.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { SessionRevocationService } from '../auth/jwt/session-revocation.service.js';
import { GeocodingModule } from '../geocoding/geocoding.module.js';
import { GEOCODING_SERVICE, type GeocodingService } from '../geocoding/geocoding.types.js';
import {
  AccountDeletionService,
  type AccountDeletionScopedRepos,
} from './account-deletion.service.js';
import { AddressesController } from './addresses.controller.js';
import { AddressesService, type AddressesScopedRepos } from './addresses.service.js';
import { DataExportService, type DataExportScopedRepos } from './data-export.service.js';
import { IdentityController } from './identity.controller.js';
import { IdentityService, type AcceptInviteTransaction } from './identity.service.js';
import { KycWebhookController } from './kyc-webhook.controller.js';
import { PersonaModule } from './persona/persona.module.js';
import { PersonaService } from './persona/persona.service.js';

const dispensaryStaffRepositoryProvider: FactoryProvider<DispensaryStaffRepository> = {
  provide: DispensaryStaffRepository,
  inject: [DRIZZLE_DB],
  useFactory: (db: Database): DispensaryStaffRepository => new DispensaryStaffRepository(db),
};

const dispensariesRepositoryProvider: FactoryProvider<DispensariesRepository> = {
  provide: DispensariesRepository,
  inject: [DRIZZLE_DB],
  useFactory: (db: Database): DispensariesRepository => new DispensariesRepository(db),
};

const webhookEventsRepositoryProvider: FactoryProvider<WebhookEventsProcessedRepository> = {
  provide: WebhookEventsProcessedRepository,
  inject: [DRIZZLE_DB],
  useFactory: (db: Database): WebhookEventsProcessedRepository =>
    new WebhookEventsProcessedRepository(db),
};

const identityServiceProvider: FactoryProvider<IdentityService> = {
  provide: IdentityService,
  inject: [
    UsersRepository,
    PersonaService,
    DispensaryStaffRepository,
    DispensariesRepository,
    DRIZZLE_DB,
  ],
  useFactory: (
    users: UsersRepository,
    persona: PersonaService,
    dispensaryStaff: DispensaryStaffRepository,
    dispensaries: DispensariesRepository,
    db: Database,
  ): IdentityService =>
    new IdentityService(users, persona, dispensaryStaff, dispensaries, ((fn) =>
      // Invite acceptance + global-role promotion commit together (C-6).
      db.transaction((tx) =>
        fn({ staff: new DispensaryStaffRepository(tx), users: new UsersRepository(tx) }),
      )) satisfies AcceptInviteTransaction),
};

const addressesServiceProvider: FactoryProvider<AddressesService> = {
  provide: AddressesService,
  inject: [DRIZZLE_DB, GEOCODING_SERVICE, ConfigService],
  useFactory: (db: Database, geocoder: GeocodingService, config: ConfigService): AddressesService =>
    new AddressesService(
      db,
      (scopedDb): AddressesScopedRepos => ({
        userAddresses: new UserAddressesRepository(scopedDb),
      }),
      geocoder,
      { maxDriftMeters: config.get<number>('GEOCODING_MAX_DRIFT_METERS') ?? 300 },
    ),
};

const accountDeletionServiceProvider: FactoryProvider<AccountDeletionService> = {
  provide: AccountDeletionService,
  inject: [DRIZZLE_DB, SessionRevocationService],
  useFactory: (db: Database, revocation: SessionRevocationService): AccountDeletionService =>
    new AccountDeletionService(
      db,
      (scopedDb): AccountDeletionScopedRepos => ({
        users: new UsersRepository(scopedDb),
        sessions: new SessionsRepository(scopedDb),
        passwordResetTokens: new PasswordResetTokensRepository(scopedDb),
        userAddresses: new UserAddressesRepository(scopedDb),
        paymentMethods: new PaymentMethodsRepository(scopedDb),
        orders: new OrdersRepository(scopedDb),
        favorites: new FavoritesRepository(scopedDb),
        pushTokens: new PushTokensRepository(scopedDb),
      }),
      revocation,
    ),
};

const dataExportServiceProvider: FactoryProvider<DataExportService> = {
  provide: DataExportService,
  inject: [DRIZZLE_DB],
  useFactory: (db: Database): DataExportService =>
    new DataExportService(
      db,
      (scopedDb): DataExportScopedRepos => ({
        users: new UsersRepository(scopedDb),
        userAddresses: new UserAddressesRepository(scopedDb),
        userIdDocuments: new UserIdDocumentsRepository(scopedDb),
        sessions: new SessionsRepository(scopedDb),
        paymentMethods: new PaymentMethodsRepository(scopedDb),
        paymentTransactions: new PaymentTransactionsRepository(scopedDb),
        orders: new OrdersRepository(scopedDb),
        orderItems: new OrderItemsRepository(scopedDb),
        orderDisputes: new OrderDisputesRepository(scopedDb),
        ageVerifications: new AgeVerificationsRepository(scopedDb),
        favorites: new FavoritesRepository(scopedDb),
        pushTokens: new PushTokensRepository(scopedDb),
        notificationPreferences: new NotificationPreferencesRepository(scopedDb),
        drivers: new DriversRepository(scopedDb),
        dispensaryStaff: new DispensaryStaffRepository(scopedDb),
      }),
    ),
};

@Module({
  imports: [AuthModule, PersonaModule, GeocodingModule],
  controllers: [IdentityController, KycWebhookController, AddressesController],
  providers: [
    dispensaryStaffRepositoryProvider,
    dispensariesRepositoryProvider,
    webhookEventsRepositoryProvider,
    identityServiceProvider,
    addressesServiceProvider,
    accountDeletionServiceProvider,
    dataExportServiceProvider,
  ],
  exports: [IdentityService, AddressesService, AccountDeletionService, DataExportService],
})
export class IdentityModule {}
