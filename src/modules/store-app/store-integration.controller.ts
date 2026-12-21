import { Body, Controller, Get, Param, Post, Put, Query, UseGuards } from '@nestjs/common';
import { ApiHeader, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';

import { Public } from '../../common/decorators/public.decorator';
import { SettingsService } from '../settings/settings.service';
import {
  CancelStoreOrderDto,
  ClaimStoreCustomerDto,
  CreateStoreOrderDto,
  EvaluateStoreOffersDto,
  SetStoreSalesmanDto,
  UpsertAppCustomerDto,
} from './dto/store-app.dto';
import { StoreAppOffersService } from './store-app-offers.service';
import { StoreAppService } from './store-app.service';
import { StoreAppCustomersService } from './store-app-customers.service';
import { StoreAppPricesService } from './store-app-prices.service';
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
    private readonly appCustomers: StoreAppCustomersService,
    private readonly prices: StoreAppPricesService,
    private readonly offers: StoreAppOffersService,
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

  // ── §10: customers who signed up in the app on their own ──────────────────

  @Post('customers/claim')
  @ApiOperation({ summary: 'The same phone is the same customer: link the app account to the VanFlow customer with this verified phone' })
  @ApiOkResponse({ description: '{ customerNumber, erpCustomerId, erpCustomerCode, name, salesman } — 404 when no (or more than one) customer has it' })
  claim(@Body() dto: ClaimStoreCustomerDto) {
    return this.appCustomers.claimByPhone(dto.phone);
  }

  @Put('app-customers/:storeUserId')
  @ApiOperation({ summary: 'An app customer VanFlow does not know picked a salesman (shows on his phone; orders go under "عميل المتجر")' })
  @ApiOkResponse({ description: '{ appCustomerId, customerNumber | null, salesman }' })
  upsertAppCustomer(@Param('storeUserId') storeUserId: string, @Body() dto: UpsertAppCustomerDto) {
    return this.appCustomers.upsert(storeUserId, dto);
  }

  @Get('customers/:customerNumber')
  @ApiOperation({ summary: 'An app customer and their salesman' })
  customer(@Param('customerNumber') customerNumber: string) {
    return this.service.customerInfo(customerNumber);
  }

  @Get('customers/:customerNumber/prices')
  @ApiOperation({ summary: "The customer's special prices (own prices, then their price list) — the app shows these instead of the list price" })
  @ApiOkResponse({ description: '{ taxBasis, items: [{ skuCode, erpSkuId, unitPrice, source }] } — unitPrice in JOD on taxBasis' })
  customerPrices(@Param('customerNumber') customerNumber: string) {
    return this.prices.forCustomer(customerNumber);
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
  @ApiOperation({
    summary: 'The customer cancels an order nobody confirmed yet; with force, the store office cancels a confirmed one too',
  })
  cancel(@Param('storeOrderId') storeOrderId: string, @Body() dto: CancelStoreOrderDto) {
    return this.service.cancel(storeOrderId, dto.force ? 'store' : 'customer', dto.reason, dto.force === true);
  }

  // ── §13: VanFlow's offers in the store app ─────────────────────────────────

  @Get('offers')
  @ApiOperation({ summary: "VanFlow's offers, with an Arabic one-line summary each — the store lists them and switches each on for the app" })
  @ApiOkResponse({ description: '{ items: StoreOffer[], serverTime }' })
  listOffers() {
    return this.offers.list();
  }

  @Get('offers/live')
  @ApiOperation({ summary: 'Offers that could apply now: ?customerNumber= (empty = a guest, offers for everyone only)' })
  @ApiOkResponse({ description: '{ offerIds: string[] }' })
  liveOffers(@Query('customerNumber') customerNumber?: string) {
    return this.offers.liveFor(customerNumber?.trim() || null);
  }

  @Post('offers/evaluate')
  @ApiOperation({ summary: 'Price a store cart with the offers the store switched on (cash payment)' })
  @ApiOkResponse({ description: '{ lines: [{ key, discount, offers }], gifts: [{ offerId, qty, choices, chosen }], applied, totalDiscount } — JOD' })
  evaluateOffers(@Body() dto: EvaluateStoreOffersDto) {
    return this.offers.evaluate(dto);
  }
}
