import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { Customer } from '../customers/entities/customer.entity';
import { CustomersModule } from '../customers/customers.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { Rep } from '../reps/entities/rep.entity';
import { SettingsModule } from '../settings/settings.module';
import { UsersModule } from '../users/users.module';
import { VouchersModule } from '../vouchers/vouchers.module';
import { StoreOrder } from './entities/store-order.entity';
import { StoreAppController, StoreOrdersController } from './store-app.controller';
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
    TypeOrmModule.forFeature([StoreOrder, Customer, Rep]),
    CustomersModule,
    VouchersModule,
    NotificationsModule,
    SettingsModule,
    UsersModule,
  ],
  controllers: [StoreIntegrationController, StoreOrdersController, StoreAppController],
  providers: [StoreAppService, StoreClient, StoreIntegrationGuard],
  exports: [StoreAppService],
})
export class StoreAppModule {}
