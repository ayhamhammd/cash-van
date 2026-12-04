import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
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
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';

import { CollectionsService } from './collections.service';
import { CreateCollectionDto } from './dto/create-collection.dto';
import { UpdateCollectionDto } from './dto/update-collection.dto';
import { ListCollectionsQuery } from './dto/query.dto';
import { BatchDepositDto } from './dto/collection-actions.dto';
import { Roles } from '../../common/decorators/roles.decorator';
import { RolesGuard } from '../../common/guards/roles.guard';
import { RequirePermissions } from '../../common/decorators/permissions.decorator';
import { RepScopeService } from '../users/rep-scope.service';
import {
  CurrentUser,
  type AuthenticatedUser,
} from '../../common/decorators/current-user.decorator';

@ApiTags('collections')
@ApiBearerAuth()
@UseGuards(RolesGuard)
@Controller({ path: 'collections', version: '1' })
export class CollectionsController {
  constructor(
    private readonly collections: CollectionsService,
    private readonly repScope: RepScopeService,
  ) {}

  @Get()
  @ApiOperation({
    summary: 'List collections',
    description: 'List cash/cheque collections with optional filters.',
  })
  @ApiOkResponse({ description: 'Collection list' })
  async list(
    @Query() query: ListCollectionsQuery,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.collections.list(query, await this.repScope.visibleRepIds(user));
  }

  @Get('summary')
  @ApiOperation({
    summary: 'Daily collection summary',
    description: 'Daily totals: collected / cash / cheque / pending / overdue.',
  })
  @ApiQuery({ name: 'date', required: false, description: 'Day to summarize (YYYY-MM-DD); defaults to today. Ignored when from/to is given.', example: '2026-05-23' })
  @ApiQuery({ name: 'from', required: false, description: 'Start of the range (ISO), as the list takes it' })
  @ApiQuery({ name: 'to', required: false, description: 'End of the range (ISO), as the list takes it' })
  @ApiQuery({ name: 'repId', required: false, description: 'Only this rep (within the caller\'s scope)' })
  @ApiQuery({ name: 'method', required: false, enum: ['cash', 'cheque'] })
  @ApiOkResponse({ description: 'Collection totals for the day or range' })
  async summary(
    @CurrentUser() user: AuthenticatedUser,
    @Query('date') date?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('repId') repId?: string,
    @Query('method') method?: string,
  ) {
    return this.collections.summary(date, await this.repScope.visibleRepIds(user), { from, to, repId, method });
  }

  @Get('aging')
  @ApiOperation({
    summary: 'Cheque aging buckets',
    description: 'Uncleared-cheque aging buckets (0-7 / 8-30 / 31-60 / 60+ days).',
  })
  @ApiOkResponse({ description: 'Aging buckets' })
  async aging(@CurrentUser() user: AuthenticatedUser) {
    return this.collections.aging(await this.repScope.visibleRepIds(user));
  }

  @Post()
  @RequirePermissions('canMakeCollection')
  @ApiOperation({
    summary: 'Record collection',
    description:
      'Record a cash or cheque collection against a customer/invoice. Requires canMakeCollection.',
  })
  @ApiCreatedResponse({ description: 'Collection recorded' })
  create(@Body() dto: CreateCollectionDto, @CurrentUser() user: AuthenticatedUser) {
    // An office user is typing the cheque in with the paper in front of him
    // and a date field on the form, so a missing due date is an oversight to
    // stop now — not, as it is for an old handset, a field he never had.
    return this.collections.create(dto, { requireChequeDueDate: user.repId == null });
  }

  @Post('batch-deposit')
  @Roles('admin', 'manager')
  @ApiOperation({
    summary: 'Batch deposit',
    description: 'Mark multiple confirmed collections as deposited. Admin/manager only.',
  })
  @ApiCreatedResponse({ description: 'Collections marked deposited' })
  batchDeposit(@Body() dto: BatchDepositDto) {
    return this.collections.batchDeposit(dto);
  }

  @Get(':id')
  @ApiOperation({
    summary: 'Get collection',
    description: 'Fetch a single collection (including its cheque, if any).',
  })
  @ApiParam({ name: 'id', format: 'uuid', description: 'Collection id' })
  @ApiOkResponse({ description: 'The collection' })
  findOne(@Param('id', ParseUUIDPipe) id: string) {
    return this.collections.detail(id);
  }

  @Patch(':id')
  @Roles('admin', 'manager')
  @ApiOperation({
    summary: 'Edit collection',
    description:
      'Edit a pending collection (amount, method, note, date, invoice link, cheque). ' +
      'Blocked once confirmed — ERP receipts are immutable. Admin/manager only.',
  })
  @ApiParam({ name: 'id', format: 'uuid', description: 'Collection id' })
  @ApiOkResponse({ description: 'The updated collection' })
  update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateCollectionDto) {
    return this.collections.update(id, dto);
  }

  @Post(':id/confirm')
  @ApiOperation({
    summary: 'Confirm collection',
    description:
      'Confirm a collection. Blocked if it has an unreconciled cheque amount mismatch.',
  })
  @ApiParam({ name: 'id', format: 'uuid', description: 'Collection id' })
  @ApiCreatedResponse({ description: 'Confirmed collection' })
  confirm(@Param('id', ParseUUIDPipe) id: string) {
    return this.collections.confirm(id);
  }
}
