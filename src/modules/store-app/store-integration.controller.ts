import { Body, Controller, Get, Param, Post, Put, Query, UseGuards } from '@nestjs/common';
import { ApiHeader, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';

import { Public } from '../../common/decorators/public.decorator';
import { SettingsService } from '../settings/settings.service';
import { CancelStoreOrderDto, CreateStoreOrderDto, SetStoreSalesmanDto } from './dto/store-app.dto';
import { StoreAppService } from './store-app.service';
import { STORE_KEY_HEADER, StoreIntegrationGuard } from './store-integration.guard';

/**
 * Called by the store backend (7StorePlace), never by a person
 * (docs/SPEC-store-app.md §4). @Public — no user JWT — and guarded by the
 * shared key instead.
 */
@ApiTags('store-integration')
@ApiHeader({ name: STORE_KEY_HEADER, required: true, description: 'Shared key from Settings → Program features → Store app' })
@Public()
@UseGuards(StoreIntegrationGuard)
@Controller({ path: 'integration/store', version: '1' })
export class StoreIntegrationController {
  constructor(
    private readonly service: StoreAppService,
    private readonly settings: SettingsService,
  ) {}

  @Get('ping')
  @ApiOperation({ summary: 'Connection test from the store' })
  async ping() {
    const s = await this.settings.get();
    return { ok: true, companyName: s.companyNameAr, companyNameEn: s.companyNameEn ?? null };
  }

  @Get('salesmen')
  @ApiOperation({ summary: 'Salesmen a customer may pick' })
  @ApiOkResponse({ description: '{ items: [{ code, name, nameEn, phone }] }' })
  async salesmen() {
    return { items: await this.service.salesmen() };
  }

  @Get('customers/:customerNumber')
  @ApiOperation({ summary: 'An app customer and their salesman' })
  customer(@Param('customerNumber') customerNumber: string) {
    return this.service.customerInfo(customerNumber);
  }

  @Put('customers/:customerNumber/salesman')
  @ApiOperation({ summary: 'The customer picked their salesman in the app' })
  setSalesman(@Param('customerNumber') customerNumber: string, @Body() dto: SetStoreSalesmanDto) {
    return this.service.setCustomerSalesman(customerNumber, dto.salesmanCode);
  }

  @Post('orders')
  @ApiOperation({ summary: 'Forward an order placed in the app (idempotent on storeOrderId)' })
  createOrder(@Body() dto: CreateStoreOrderDto) {
    return this.service.createOrder(dto);
  }

  @Get('orders/status')
  @ApiOperation({ summary: 'Statuses of store orders: ?ids=a,b,c (max 200)' })
  statuses(@Query('ids') ids?: string) {
    return this.service.statuses((ids ?? '').split(','));
  }

  @Post('orders/:storeOrderId/cancel')
  @ApiOperation({ summary: 'The customer cancels an order nobody confirmed yet' })
  cancel(@Param('storeOrderId') storeOrderId: string, @Body() dto: CancelStoreOrderDto) {
    return this.service.cancel(storeOrderId, 'customer', dto.reason);
  }
}
