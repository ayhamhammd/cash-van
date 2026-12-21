import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { Customer } from '../customers/entities/customer.entity';
import { CustomersModule } from '../customers/customers.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { Offer } from '../offers/entities/offer.entity';
import { OffersModule } from '../offers/offers.module';
import { Rep } from '../reps/entities/rep.entity';
import { SettingsModule } from '../settings/settings.module';
import { UsersModule } from '../users/users.module';
import { VouchersModule } from '../vouchers/vouchers.module';
import { StoreAppCustomer } from './entities/store-app-customer.entity';
import { StoreOrder } from './entities/store-order.entity';
import { StoreAppController, StoreAppCustomersController, StoreOrdersController } from './store-app.controller';
import { StoreAppCustomersService } from './store-app-customers.service';
import { StoreAppOffersService } from './store-app-offers.service';
import { StoreAppPricesService } from './store-app-prices.service';
import { StoreAppService } from './store-app.service';
import { StoreClient } from './store-client';
import { StoreIntegrationController } from './store-integration.controller';
import { StoreIntegrationGuard } from './store-integration.guard';

/**
 * The customers' store app (7StorePlace) connected to VanFlow —
 * docs/SPEC-store-app.md. Behind Settings → Program features → Store app.
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([StoreOrder, StoreAppCustomer, Customer, Rep, Offer]),
    OffersModule,
    CustomersModule,
    VouchersModule,
    NotificationsModule,
    SettingsModule,
    UsersModule,
  ],
  controllers: [StoreIntegrationController, StoreOrdersController, StoreAppController, StoreAppCustomersController],
  providers: [StoreAppService, StoreAppCustomersService, StoreAppPricesService, StoreAppOffersService, StoreClient, StoreIntegrationGuard],
  exports: [StoreAppService, StoreAppCustomersService],
})
export class StoreAppModule {}
