import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Put, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';

import { CurrentUser } from '../../common/decorators/current-user.decorator';
import type { AuthenticatedUser } from '../../common/decorators/current-user.decorator';
import { RequirePermissions } from '../../common/decorators/permissions.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { RolesGuard } from '../../common/guards/roles.guard';
import { RepScopeService } from '../users/rep-scope.service';
import {
  ActivateStoreAppDto,
  CancelStoreOrderDto,
  ConvertAppCustomerDto,
  DeliverStoreOrderDto,
  EditStoreOrderDto,
  ListAppCustomersQuery,
  ListStoreOrdersQuery,
  ReassignStoreOrderDto,
} from './dto/store-app.dto';
import { StoreAppService } from './store-app.service';
import { StoreAppCustomersService } from './store-app-customers.service';
import { StoreClient } from './store-client';

/** Store orders on the dashboard (docs/SPEC-store-app.md §5). */
@ApiTags('store-orders')
@ApiBearerAuth()
@Controller({ path: 'store-orders', version: '1' })
export class StoreOrdersController {
  constructor(
    private readonly service: StoreAppService,
    private readonly repScope: RepScopeService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'Orders customers placed in the store app', description: 'Scoped to the salesmen the user may see.' })
  @ApiOkResponse({ description: '{ items, total, counts: { RECEIVED, CONFIRMED, DELIVERED, CANCELLED } }' })
  async list(@Query() query: ListStoreOrdersQuery, @CurrentUser() user: AuthenticatedUser) {
    return this.service.list(query, await this.repScope.visibleRepIds(user));
  }

  @Get('open')
  @ApiOperation({
    summary: 'Open orders (RECEIVED / CONFIRMED) per customer — the salesman must deliver them before any other sale to that customer',
    description: 'Scoped to the salesmen the user may see. Small on purpose: the salesman app keeps it for offline use.',
  })
  @ApiOkResponse({ description: '{ items: [{ id, storeOrderNumber, customerId, customerNumber, status }] }' })
  async open(@CurrentUser() user: AuthenticatedUser) {
    return { items: await this.service.openOrders(await this.repScope.visibleRepIds(user)) };
  }

  @Get(':id')
  @ApiOperation({ summary: 'One store order with its lines and the customer contact' })
  @ApiParam({ name: 'id', format: 'uuid' })
  async detail(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthenticatedUser) {
    return this.service.detail(id, await this.repScope.visibleRepIds(user));
  }

  @Put(':id/lines')
  @RequirePermissions('canMakeVoucher')
  @ApiOperation({
    summary: 'Edit a waiting store order: its complete new lines',
    description:
      'Only while RECEIVED. Rebuilds the draft ORDER (store prices kept for SKUs the customer ordered, offers per the store offers mode) and pushes the new lines to the store app.',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  async editLines(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: EditStoreOrderDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.service.editLines(id, dto.lines, await this.repScope.visibleRepIds(user));
  }

  @Post(':id/reassign')
  @UseGuards(RolesGuard)
  @Roles('admin', 'manager')
  @ApiOperation({ summary: 'Hand a waiting store order to another salesman (optionally the customer too)' })
  @ApiParam({ name: 'id', format: 'uuid' })
  async reassign(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReassignStoreOrderDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.service.reassign(id, dto.repId, dto.moveCustomer === true, await this.repScope.visibleRepIds(user));
  }

  @Post(':id/deliver')
  @RequirePermissions('canMakeVoucher')
  @ApiOperation({ summary: 'Delivered: the confirmed ORDER becomes the salesman\'s SALE (cash or on account) and is closed' })
  @ApiParam({ name: 'id', format: 'uuid' })
  async deliver(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DeliverStoreOrderDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.service.deliver(id, dto.paymentType, await this.repScope.visibleRepIds(user));
  }

  @Post(':id/confirm')
  @RequirePermissions('canMakeVoucher')
  @ApiOperation({ summary: 'Confirm: post the ORDER for the salesman to deliver' })
  @ApiParam({ name: 'id', format: 'uuid' })
  confirm(@Param('id', ParseUUIDPipe) id: string) {
    return this.service.confirm(id);
  }

  @Post(':id/cancel')
  @RequirePermissions('canMakeVoucher')
  @ApiOperation({ summary: 'Cancel an order nobody confirmed yet (its draft is deleted)' })
  @ApiParam({ name: 'id', format: 'uuid' })
  cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CancelStoreOrderDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.service.cancelFromOffice(id, user?.sub ?? null, dto.reason);
  }
}

/** Switching a customer on for the store app, from their page (docs/SPEC-store-app.md §3). */
@ApiTags('store-app')
@ApiBearerAuth()
@UseGuards(RolesGuard)
@Roles('admin', 'manager')
@Controller({ version: '1' })
export class StoreAppController {
  constructor(
    private readonly service: StoreAppService,
    private readonly store: StoreClient,
  ) {}

  @Post('customers/:id/store-app/activate')
  @ApiOperation({
    summary: 'Activate a customer on the store app',
    description:
      'Creates or updates the app account on the same ERP customer. Without a password the store generates one, returned ONCE.',
  })
  @ApiParam({ name: 'id', format: 'uuid', description: 'Customer id' })
  activate(@Param('id', ParseUUIDPipe) id: string, @Body() dto: ActivateStoreAppDto) {
    return this.service.activate(id, dto);
  }

  @Post('customers/:id/store-app/deactivate')
  @ApiOperation({ summary: 'Switch a customer off the store app' })
  @ApiParam({ name: 'id', format: 'uuid', description: 'Customer id' })
  deactivate(@Param('id', ParseUUIDPipe) id: string) {
    return this.service.deactivate(id);
  }

  @Post('settings/store-app/test')
  @Roles('admin')
  @ApiOperation({ summary: 'Test the connection to the store backend' })
  test() {
    return this.store.ping();
  }
}

/**
 * Store-app customers VanFlow does not know yet (docs/SPEC-store-app.md §10):
 * the salesman sees the ones who picked him and creates them as customers,
 * prefilled from the app.
 */
@ApiTags('store-app-customers')
@ApiBearerAuth()
@Controller({ path: 'store-app-customers', version: '1' })
export class StoreAppCustomersController {
  constructor(
    private readonly service: StoreAppCustomersService,
    private readonly repScope: RepScopeService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'App customers who picked a salesman (scoped to the salesmen the user may see)' })
  @ApiOkResponse({ description: '{ items: [{ id, displayName, name, phone, address, latitude, longitude, repName, customerNumber, convertedAt, orders }] }' })
  async list(@Query() q: ListAppCustomersQuery, @CurrentUser() user: AuthenticatedUser) {
    return { items: await this.service.list(q.status ?? 'pending', await this.repScope.visibleRepIds(user)) };
  }

  @Get(':id')
  @ApiParam({ name: 'id', format: 'uuid' })
  async one(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthenticatedUser) {
    return this.service.one(id, await this.repScope.visibleRepIds(user));
  }

  @Post(':id/convert')
  @RequirePermissions('canAddCustomer')
  @ApiOperation({
    summary: 'Create the app customer as a real customer',
    description: 'Prefilled from the app (name, phone, address, location); the picked salesman owns it; the store account is linked so later orders go under it.',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  async convert(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ConvertAppCustomerDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.service.convert(id, { userId: user.sub, visibleRepIds: await this.repScope.visibleRepIds(user) }, dto);
  }
}
