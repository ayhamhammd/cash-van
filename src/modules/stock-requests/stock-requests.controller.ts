import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
} from '@nestjs/swagger';

import { StockRequestsService } from './stock-requests.service';
import {
  ApproveStockRequestDto,
  CreateStockRequestDto,
  ListStockRequestsQueryDto,
  RejectStockRequestDto,
  AttachTransferDto,
} from './dto/stock-request.dto';
import {
  CurrentUser,
  AuthenticatedUser,
} from '../../common/decorators/current-user.decorator';
import { RequireAnyPermission } from '../../common/decorators/permissions.decorator';
import { RolesGuard } from '../../common/guards/roles.guard';
import { RepScopeService } from '../users/rep-scope.service';
import { CreateVoucherDto } from '../vouchers/dto/create-voucher.dto';

@ApiTags('stock-requests')
@ApiBearerAuth()
@UseGuards(RolesGuard)
@Controller({ path: 'stock-requests', version: '1' })
export class StockRequestsController {
  constructor(
    private readonly service: StockRequestsService,
    private readonly repScope: RepScopeService,
  ) {}

  @Post()
  @ApiOperation({
    summary: 'Request stock for the van',
    description:
      "A salesman asks for items to be loaded onto their own van. The destination is the caller's " +
      'assigned van store; the source warehouse is chosen by the manager at approval time.',
  })
  @ApiCreatedResponse({ description: 'The pending request, with its lines' })
  create(@Body() dto: CreateStockRequestDto, @CurrentUser() user: AuthenticatedUser) {
    return this.service.create(dto, user);
  }

  @Get()
  @RequireAnyPermission('canApproveStockRequest')
  @ApiOperation({ summary: 'Stock request queue', description: 'Newest first, rep-scoped.' })
  @ApiOkResponse({ description: '{ items, total }' })
  async list(
    @Query() q: ListStockRequestsQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.service.list(q, await this.repScope.visibleRepIds(user));
  }

  @Get('mine')
  @ApiOperation({
    summary: 'My stock requests',
    description: "The calling salesman's own requests, newest first. The app polls this for decisions.",
  })
  @ApiOkResponse({ description: 'StockRequest[]' })
  mine(@CurrentUser('sub') userId: string) {
    return this.service.listMine(userId);
  }

  @Get('main-store')
  @ApiOperation({
    summary: 'The main store',
    description:
      'Which depot van loads and ORDERS are drawn from (settings, else the ERP main, else the ' +
      'lowest-numbered depot) — without the stock. The dashboard defaults an order converted to ' +
      'a sale to it.',
  })
  @ApiOkResponse({ description: '{ storeNumber, storeName } (both null when no depot exists)' })
  mainStore() {
    return this.service.mainStore();
  }

  @Get('main-store-stock')
  @ApiOperation({
    summary: 'Main-store availability',
    description:
      "Current stock in the main depot per pool — what a van load can draw from. " +
      'The app shows it beside each item when requesting, and create() rejects a ' +
      'request for more than this.',
  })
  @ApiOkResponse({ description: '{ storeNumber, storeName, items[] }' })
  mainStoreStock() {
    return this.service.mainStoreStock();
  }

  @Get(':id')
  @ApiOperation({ summary: 'Request detail, with lines' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ description: 'StockRequest' })
  one(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthenticatedUser) {
    return this.service.findOne(id, user);
  }

  @Post(':id/approve')
  @RequireAnyPermission('canApproveStockRequest')
  @ApiOperation({
    summary: 'Approve, in full or in part',
    description:
      'Chooses the source warehouse and, optionally, a granted quantity per line. Lines left out ' +
      'are granted in full. Approval does NOT move van stock — that happens when the salesman ' +
      'confirms receipt.',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ description: 'Approved request' })
  approve(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ApproveStockRequestDto,
    @CurrentUser() reviewer: AuthenticatedUser,
  ) {
    return this.service.approve(id, dto, reviewer);
  }

  @Post(':id/reject')
  @RequireAnyPermission('canApproveStockRequest')
  @ApiOperation({ summary: 'Reject with a reason (shown verbatim to the salesman)' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ description: 'Rejected request' })
  reject(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RejectStockRequestDto,
    @CurrentUser() reviewer: AuthenticatedUser,
  ) {
    return this.service.reject(id, dto.reason, reviewer);
  }

  @Post(':id/cancel')
  @ApiOperation({ summary: 'Salesman withdraws their own pending request' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ description: 'Cancelled request' })
  cancel(@Param('id', ParseUUIDPipe) id: string, @CurrentUser('sub') userId: string) {
    return this.service.cancel(id, userId);
  }

  @Post(':id/transfer')
  @RequireAnyPermission('canApproveStockRequest')
  @ApiOperation({
    summary: 'Record the transfer the office raised for this request',
    description:
      'Links an existing TRANSFER voucher into the van (raised from the vouchers page, or ' +
      "mirrored from the ERP's own transfer) to an approved request. Moves it to transferred " +
      'and tells the salesman to check the goods. Refused for a voucher that is not a transfer ' +
      'into this van, or that another request already claims.',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ description: 'Transferred request, with transferVoucherNumber set' })
  attachTransfer(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AttachTransferDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.service.attachTransfer(id, dto.voucherNumber, user);
  }

  @Post(':id/fulfil')
  @RequireAnyPermission('canApproveStockRequest')
  @ApiOperation({
    summary: 'Load an approved request onto the van with one transfer',
    description:
      'Claims the request and posts the TRANSFER voucher in one step, so the same request can ' +
      'never be loaded twice. 409 when it was already loaded.',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ description: 'Transferred request, with transferVoucherNumber set' })
  fulfil(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateVoucherDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.service.fulfilWithTransfer(id, dto, user);
  }

  @Delete(':id')
  @RequireAnyPermission('canApproveStockRequest')
  @ApiOperation({
    summary: 'Hide a decided request',
    description:
      'Soft delete — the row is kept for history and disappears from the queue. Refused only ' +
      'for pending requests (reject them instead, so the salesman gets a reason) and for any ' +
      'request that stock has already moved against.',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ description: '{ id }' })
  remove(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthenticatedUser) {
    return this.service.softDelete(id, user);
  }

  @Post(':id/receive')
  @ApiOperation({
    summary: 'The salesman confirms he received and checked the goods',
    description:
      'A confirmation only — moves no stock; the office transfer already did. Allowed once the ' +
      'request is transferred (409 STOCK_REQUEST_NOT_TRANSFERRED before that). Repeating it ' +
      'returns the confirmed request. Only the requester can confirm.',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ description: 'The request, now received' })
  receive(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthenticatedUser) {
    return this.service.markReceived(id, user);
  }
}
