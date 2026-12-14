import {
  Body,
  Controller,
  ForbiddenException,
  NotFoundException,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiBearerAuth,
  ApiOkResponse,
  ApiParam,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';

import { ErpSyncService } from './erp-sync.service';
import { ErpOutboxService } from './erp-outbox.service';
import { ErpOutboxSweepService } from './erp-outbox-sweep.service';
import { ErpOutboxStatus } from './entities/erp-outbox.entity';
import { ErpInboxQueryDto } from './dto/erp-inbox-query.dto';
import { Public } from '../../common/decorators/public.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { RolesGuard } from '../../common/guards/roles.guard';

@ApiTags('erp-sync')
@ApiBearerAuth()
@UseGuards(RolesGuard)
@Roles('admin')
@Controller({ path: 'erp', version: '1' })
export class ErpSyncController {
  constructor(
    private readonly sync: ErpSyncService,
    private readonly outbox: ErpOutboxService,
    private readonly sweep: ErpOutboxSweepService,
  ) {}

  @Post('sync/now')
  @ApiOperation({
    summary: 'Start an inbound catalog pull',
    description:
      'Starts a FAST sweep (organization, warehouses, categories, units, tobacco ' +
      'profiles, items, customers, price lists, per-store stock movements, receipts) ' +
      'in the background and returns immediately — a full sweep takes minutes and ' +
      'used to time the caller out. Poll GET /erp/sync/status for progress. The ' +
      'heavy per-customer price pull is excluded here; it runs nightly and from its ' +
      'own row button. No-op when ERP mode is off. Admin only.',
  })
  @ApiAcceptedResponse({ description: '{ started: true } — watch /erp/sync/status' })
  @HttpCode(HttpStatus.ACCEPTED)
  syncNow() {
    return this.sync.startFullSync();
  }

  @Post('sync/entity/:entity')
  @ApiOperation({
    summary: 'Re-run ONE sync step',
    description:
      'Runs a single entity on its own — the per-row button in Settings → ERP. Use ' +
      'it to retry a step that failed without re-running the whole catalogue, or to ' +
      'pull `customer_price` on demand (it is excluded from the 5-minute sweep ' +
      'because it costs one ERP call per customer). Accepts any name from ' +
      'GET /erp/sync/entities, including `movements:<storeCode>`. Runs in the ' +
      'background; poll GET /erp/sync/status. Admin only.',
  })
  @ApiAcceptedResponse({ description: '{ started: true } — watch /erp/sync/status' })
  @HttpCode(HttpStatus.ACCEPTED)
  syncEntity(@Param('entity') entity: string) {
    return this.sync.startEntity(entity);
  }

  @Get('sync/entities')
  @ApiOperation({
    summary: 'Syncable entity names',
    description: 'Every name POST /erp/sync/entity/:entity accepts, with its tier. Admin only.',
  })
  @ApiOkResponse({ description: 'Entity names + tier' })
  syncEntities() {
    return this.sync.syncableEntities();
  }

  @Get('sync/activity')
  @ApiOperation({
    summary: 'What is running right now',
    description: 'The in-flight sweep (if any) and the entities currently pulling. Admin only.',
  })
  @ApiOkResponse({ description: 'Live sync activity' })
  syncActivity() {
    return this.sync.syncActivity();
  }

  @Post('webhook')
  @Public()
  @ApiOperation({
    summary: 'ERP change webhook (push)',
    description:
      'Called by the ERP the moment any synced data changes (stock, items, customers, stores, org). Authenticated by the shared ERP_WEBHOOK_SECRET header, NOT a JWT. Schedules an immediate debounced inbound pull and returns 200 at once. When the body names a stock change ({ entity: "stock" }), the pull is followed by the same van-stock match as the Match ERP button.',
  })
  @ApiOkResponse({ description: 'Accepted' })
  webhook(
    @Headers('x-webhook-secret') secret?: string,
    @Body() body?: { entity?: unknown },
  ): { accepted: boolean } {
    const expected = process.env.ERP_WEBHOOK_SECRET;
    if (!expected || secret !== expected) {
      throw new ForbiddenException('Invalid webhook secret');
    }
    this.sync.triggerWebhookSync(typeof body?.entity === 'string' ? body.entity : undefined);
    return { accepted: true };
  }

  @Post('sync/refresh')
  @ApiOperation({
    summary: 'Full master-data refresh from the ERP',
    description:
      'Re-pulls all company info, stores, items (incl. old + price/cost), customers, ' +
      'price lists AND per-customer prices from the ERP (full, not incremental). ' +
      'Runs in the background and returns immediately. Admin only.',
  })
  @ApiAcceptedResponse({ description: '{ started: true } — watch /erp/sync/status' })
  @HttpCode(HttpStatus.ACCEPTED)
  refresh() {
    return this.sync.startRefresh();
  }

  @Get('reconcile/customers')
  @UseGuards(RolesGuard)
  @Roles('admin')
  @ApiOperation({
    summary: 'Compare the local customer list with the ERP (read-only)',
    description:
      'Counts how many customers match, how many the ERP has that are missing here, ' +
      'and how many exist here that the ERP does not have — with a sample of each. ' +
      'Changes nothing. Use POST to act on it.',
  })
  @ApiOkResponse({ description: 'The comparison' })
  reconcileCustomersReport() {
    return this.sync.reconcileCustomers();
  }

  @Post('reconcile/customers')
  @UseGuards(RolesGuard)
  @Roles('admin')
  @ApiOperation({
    summary: 'Archive local customers the ERP does not have',
    description:
      'Soft-deletes every customer that exists here but not in the ERP, so the two ' +
      'lists match. Their vouchers and collections stay readable. Customers that ' +
      'have traded are SKIPPED unless includeWithHistory=true. Requires confirm=true — ' +
      'without it this behaves exactly like the GET. Admin only.',
  })
  @ApiOkResponse({ description: 'What was archived' })
  reconcileCustomersApply(
    @Query('confirm') confirm?: string,
    @Query('includeWithHistory') includeWithHistory?: string,
  ) {
    return this.sync.reconcileCustomers({
      // Anything other than an explicit "true" is a dry run. This deletes in
      // bulk on a live system; a mistyped flag must fall back to reporting.
      apply: confirm === 'true',
      includeWithHistory: includeWithHistory === 'true',
    });
  }

  @Get('invoices/:erpId')
  @ApiOperation({
    summary: 'One ERP invoice, with its lines',
    description:
      'Reads the document live from the ERP. The local mirror holds headers only ' +
      '— enough to credit a salesman and total a period, not to show what was on ' +
      'the invoice. Returns 404 when the ERP is off or does not have it.',
  })
  @ApiParam({ name: 'erpId', description: "The ERP's invoice id" })
  @ApiOkResponse({ description: 'The invoice and its lines' })
  async erpInvoice(@Param('erpId') erpId: string) {
    const doc = await this.sync.erpInvoiceDetail(erpId);
    if (!doc) throw new NotFoundException('That invoice is not available from the ERP right now');
    return doc;
  }

  @Get('sync/status')
  @ApiOperation({ summary: 'ERP sync status', description: 'Per-entity cursor + last run. Admin only.' })
  @ApiOkResponse({ description: 'Sync cursors' })
  status() {
    return this.sync.status();
  }

  @Get('sync/drift')
  @ApiOperation({
    summary: 'Stock drift: ERP snapshot vs cash-van on-hand',
    description:
      "Read-only. Pulls the ERP's absolute /van/stock snapshot and compares it, " +
      'per (store, item, pool), against cash-van\'s computed balance, listing every ' +
      'divergence and by how much. Writes nothing. Admin only. See ' +
      'docs/PLAN-erp-sync-reconciliation.md.',
  })
  @ApiOkResponse({ description: 'Drift report' })
  drift() {
    return this.sync.computeStockDrift();
  }

  @Post('sync/reconcile-stock')
  @ApiOperation({
    summary: 'Make van stock match the ERP',
    description:
      "Drains the movement feed, reads the ERP's absolute /van/stock snapshot, and " +
      'posts one correcting voucher per store so cash-van\'s on-hand equals the ' +
      "ERP's exactly. A store with documents still queued for the ERP is SKIPPED " +
      'and reported — correcting towards a snapshot that has not seen a van\'s own ' +
      'sales yet would put sold goods back on the van. Pass ?dryRun=1 to see what ' +
      'it would change without writing anything. Admin only.',
  })
  @ApiOkResponse({ description: 'What was corrected, and what was left alone' })
  reconcileStock(@Query('dryRun') dryRun?: string) {
    return this.sync.reconcileStockToErp({ dryRun: dryRun === '1' || dryRun === 'true' });
  }

  @Post('sync/movements/catch-up')
  @ApiOperation({
    summary: 'Skip stock-movement history (post API-key switch)',
    description:
      'Seeds every movements:* cursor to now so the next pull ignores past movements. Run ONCE right after moving the ERP API key to a dedicated integration user, to avoid re-mirroring history and double-counting stock. Admin only.',
  })
  @ApiOkResponse({ description: 'Seeded cursors + timestamp' })
  catchUpMovements() {
    return this.sync.catchUpMovements();
  }

  @Get('export/pending')
  @ApiOperation({
    summary: 'Pending manual exports',
    description:
      'Posted vouchers (sale/return/order/transfer/in/out) + confirmed collections not yet pushed to the ERP. Used when direct export is OFF. Admin only.',
  })
  @ApiOkResponse({ description: 'Pending vouchers + collections' })
  pendingExports() {
    return this.sync.listPendingExports();
  }

  @Post('export/all')
  @ApiOperation({
    summary: 'Export all pending',
    description: 'Queue every pending voucher + collection for ERP push. Admin only.',
  })
  @ApiOkResponse({ description: 'Counts queued' })
  exportAll() {
    return this.sync.exportAllPending();
  }

  @Post('export/voucher/:voucherNumber')
  @ApiOperation({ summary: 'Export one voucher to the ERP', description: 'Admin only.' })
  @ApiOkResponse({ description: 'Queued' })
  exportVoucher(@Param('voucherNumber') voucherNumber: string) {
    return this.sync.exportVoucher(voucherNumber);
  }

  @Post('export/collection/:id')
  @ApiOperation({ summary: 'Export one collection to the ERP', description: 'Admin only.' })
  @ApiOkResponse({ description: 'Queued' })
  exportCollection(@Param('id', ParseUUIDPipe) id: string) {
    return this.sync.exportCollection(id);
  }

  @Get('categories')
  @ApiOperation({ summary: 'List ERP categories', description: 'Passthrough for the item form. Admin only.' })
  erpCategories() {
    return this.sync.listErpCategories();
  }

  @Get('tax-rates')
  @ApiOperation({ summary: 'List ERP tax rates', description: 'Passthrough for the item form. Admin only.' })
  erpTaxRates() {
    return this.sync.listErpTaxRates();
  }

  @Get('chart-of-accounts')
  @ApiOperation({
    summary: 'List ERP GL accounts',
    description: 'Postable (leaf) chart-of-accounts entries for linking rep cash boxes. Admin only.',
  })
  erpChartOfAccounts() {
    return this.sync.listErpChartOfAccounts();
  }

  @Get('outbox')
  @ApiOperation({ summary: 'Outbound queue', description: 'Van docs queued/failed for the ERP. Admin only.' })
  @ApiOkResponse({ description: 'Outbox rows' })
  outboxList(@Query('status') status?: ErpOutboxStatus) {
    return this.outbox.list(status);
  }

  @Get('outbox/inbox')
  // Managers as well as admins, as on the sync inbox it sits beside: whoever
  // chases a sale that never left the phone also chases one that never reached
  // the ERP, and needs to see whose van and which customer to do it.
  @Roles('admin', 'manager')
  @ApiOperation({
    summary: 'Documents not yet in the ERP',
    description:
      'The outbox as the office reads it: each row with its rep, customer, document date and ' +
      'amount, plus whole-table counts. status=pending|failed|posted; failed includes dead letters.',
  })
  @ApiOkResponse({ description: '{ items, total, pending, failed }' })
  outboxInbox(@Query() q: ErpInboxQueryDto) {
    return this.outbox.inbox(q);
  }

  // Declared before outbox/:id/retry, which would otherwise read "dead-letters" as an id.
  @Post('outbox/dead-letters/retry')
  @ApiOperation({
    summary: 'Re-queue every dead letter',
    description:
      'Puts every dead-letter row back in the queue for the drain to send. Safe to repeat: ' +
      'each push is idempotent on its externalId, and a document the ERP already holds is ' +
      'treated as sent. Admin only.',
  })
  @ApiOkResponse({ description: '{ requeued }' })
  outboxRetryDeadLetters() {
    return this.outbox.retryDeadLetters();
  }

  @Post('outbox/:id/retry')
  // A manager can retry from the "not in the ERP" screen, as from the sync
  // inbox. Safe to hand out: a push is idempotent on its externalId.
  @Roles('admin', 'manager')
  @ApiOperation({ summary: 'Retry an outbound push', description: 'Re-attempt one queued/failed/dead-letter row. Admin or manager.' })
  @ApiOkResponse({ description: 'The updated outbox row' })
  outboxRetry(@Param('id', ParseUUIDPipe) id: string) {
    return this.outbox.retry(id);
  }

  @Post('outbox/sweep')
  @ApiOperation({
    summary: 'Find posted vouchers with no ERP outbox row, and queue them',
    description:
      'The backstop for the transactional enqueue. It runs hourly on its own; ' +
      'this triggers it now. The count it returns SHOULD be zero — a non-zero ' +
      'one means a posted document reached voucher_headers by a route that does ' +
      'not queue it, and each hit is an invoice that exists here and has never ' +
      'existed in the ERP. Run it once on an installation being upgraded, before ' +
      'anything else, to measure the backlog left by the old post-commit push.',
  })
  @ApiOkResponse({ description: '{ found, queued }' })
  outboxSweep() {
    return this.sweep.sweep();
  }
}
