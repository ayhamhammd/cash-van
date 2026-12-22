import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Inject,
  forwardRef,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, Repository } from 'typeorm';
import { EventEmitter2 } from '@nestjs/event-emitter';

import { StockRequest, StockRequestStatus } from './entities/stock-request.entity';
import { StockRequestItem } from './entities/stock-request-item.entity';
import {
  ApproveStockRequestDto,
  CreateStockRequestDto,
  ListStockRequestsQueryDto,
} from './dto/stock-request.dto';
import { Rep } from '../reps/entities/rep.entity';
import { User } from '../users/entities/user.entity';
import { Warehouse } from '../warehouses/entities/warehouse.entity';
import { AppSettings } from '../settings/entities/app-settings.entity';
import { ItemCart } from '../items/entities/item-cart.entity';
import { RepScopeService } from '../users/rep-scope.service';
import { NotificationsService } from '../notifications/notifications.service';
import { VouchersService } from '../vouchers/vouchers.service';
import { ErpOutboxService } from '../erp-sync/erp-outbox.service';
import { ErpSyncService } from '../erp-sync/erp-sync.service';
import { CreateVoucherDto } from '../vouchers/dto/create-voucher.dto';
import { AuthenticatedUser } from '../../common/decorators/current-user.decorator';

/** One message for every decision gate, so a refusal reads the same everywhere. */
const CANNOT_DECIDE = 'You are not allowed to decide stock requests.';

@Injectable()
export class StockRequestsService {
  private readonly logger = new Logger(StockRequestsService.name);

  constructor(
    @InjectRepository(StockRequest)
    private readonly repo: Repository<StockRequest>,
    @InjectRepository(StockRequestItem)
    private readonly itemsRepo: Repository<StockRequestItem>,
    @InjectRepository(Rep)
    private readonly reps: Repository<Rep>,
    @InjectRepository(User)
    private readonly users: Repository<User>,
    @InjectRepository(Warehouse)
    private readonly warehouses: Repository<Warehouse>,
    @InjectRepository(AppSettings)
    private readonly settings: Repository<AppSettings>,
    @InjectRepository(ItemCart)
    private readonly items: Repository<ItemCart>,
    // The vouchers module already imports this one's siblings; break the cycle
    // the same way approvals does.
    @Inject(forwardRef(() => VouchersService))
    private readonly vouchers: VouchersService,
    // Deferred: erp-sync imports this module's entity, so the graph closes.
    @Inject(forwardRef(() => ErpOutboxService))
    private readonly erpOutbox: ErpOutboxService,
    @Inject(forwardRef(() => ErpSyncService))
    private readonly erpSync: ErpSyncService,
    private readonly repScope: RepScopeService,
    private readonly notifications: NotificationsService,
    private readonly events: EventEmitter2,
    private readonly dataSource: DataSource,
  ) {}

  // ── Creation (mobile) ──────────────────────────────────────────────────────

  /**
   * A salesman asks for stock to be loaded onto their van.
   *
   * Item names and unit factors are snapshotted from the catalogue here rather
   * than trusted from the request body: the app sends what it last synced, which
   * can be days old, and the manager has to review what the item IS.
   */
  async create(dto: CreateStockRequestDto, user: AuthenticatedUser): Promise<StockRequest> {
    await this.assertCan(user, 'canRequestStock', 'You are not allowed to request stock.');
    const rep = await this.reps.findOne({ where: { userId: user.sub } });
    if (!rep) {
      throw new ForbiddenException('Only a salesman can request stock for a van');
    }
    if (!rep.vanId) {
      throw new BadRequestException('This salesman has no van store assigned');
    }
    const van = await this.warehouses.findOne({ where: { id: rep.vanId } });
    if (!van) {
      throw new BadRequestException('This salesman has no van store assigned');
    }

    // Two lines for the same pool would become two transfer lines for the same
    // pool — legal, but it reads as a mistake to the manager and doubles on
    // approval. Merge instead of rejecting: the salesman meant the total.
    const merged = new Map<string, { line: CreateStockRequestDto['items'][number]; qty: number }>();
    for (const line of dto.items) {
      const key = `${line.itemNumber}|${line.stockUnitCode ?? ''}|${line.unitBaseQty ?? 1}`;
      const seen = merged.get(key);
      if (seen) seen.qty += line.qtyOfUnit;
      else merged.set(key, { line, qty: line.qtyOfUnit });
    }

    const itemNumbers = [...new Set(dto.items.map((i) => i.itemNumber))];
    const catalogue = await this.items.find({ where: { itemNumber: In(itemNumbers) } });
    const byNumber = new Map(catalogue.map((i) => [i.itemNumber, i]));
    const missing = itemNumbers.filter((n) => !byNumber.has(n));
    if (missing.length) {
      throw new BadRequestException(`Unknown item(s): ${missing.join(', ')}`);
    }

    const vanQty = await this.vanQtyByPool(van.whNumber, itemNumbers);

    // A van load cannot draw more than the company depots actually hold. Vans are
    // sourced from ANY non-van depot (the manager picks the exact one at approval,
    // the main store only as the default), so availability here is the item's live
    // stock SUMMED ACROSS ALL DEPOTS — the same total the dashboard shows. Checking
    // one nominal "main store" wrongly rejected a request when the goods sat in
    // another depot. Skipped entirely if there are no depots (nothing to check).
    const depots = await this.depotStoreNumbers();
    const depotQty = await this.depotAvailabilityByPool(itemNumbers, depots);
    const over: string[] = [];
    for (const { line, qty } of merged.values()) {
      const factor = line.unitBaseQty && line.unitBaseQty > 0 ? line.unitBaseQty : 1;
      const pool = line.stockUnitCode ?? '';
      const requestedBase = qty * factor;
      const available = depotQty.get(`${line.itemNumber}|${pool}`) ?? 0;
      if (depots.length > 0 && requestedBase > available + 1e-6) {
        const name = byNumber.get(line.itemNumber)?.nameAr ?? line.itemNumber;
        over.push(`${name}: طلب ${requestedBase} / المتوفر ${available}`);
      }
    }
    if (over.length) {
      throw new BadRequestException({
        message: `الكمية المطلوبة تتجاوز المتوفر في المستودعات: ${over.join('؛ ')}`,
        code: 'STOCK_REQUEST_EXCEEDS_AVAILABLE',
        store: null,
        items: over,
      });
    }

    const rows: StockRequestItem[] = [];
    for (const { line, qty } of merged.values()) {
      const item = byNumber.get(line.itemNumber)!;
      const factor = line.unitBaseQty && line.unitBaseQty > 0 ? line.unitBaseQty : 1;
      const pool = line.stockUnitCode ?? '';
      rows.push(
        this.itemsRepo.create({
          itemNumber: item.itemNumber,
          itemName: item.nameAr ?? item.nameEn ?? item.itemNumber,
          stockUnitCode: pool,
          itemUnitId: line.itemUnitId ?? null,
          unitName: line.unitName ?? null,
          unitBaseQty: factor,
          qtyOfUnit: qty.toFixed(3),
          baseQty: (qty * factor).toFixed(3),
          vanQtyAtRequest: (vanQty.get(`${item.itemNumber}|${pool}`) ?? 0).toFixed(3),
        }),
      );
    }

    const saved = await this.repo.save(
      this.repo.create({
        requestNumber: await this.nextRequestNumber(),
        status: 'pending',
        requesterUser: user.sub,
        repId: rep.id,
        vanStoreNumber: van.whNumber,
        note: dto.note ?? null,
        items: rows,
      }),
    );

    await this.announceRequested(saved, rep);
    return this.findOneOrThrow(saved.id);
  }

  // ── Reading ───────────────────────────────────────────────────────────────

  /**
   * @param visibleRepIds null = unrestricted; an array (possibly empty) limits
   *   the queue to those reps. See docs/SPEC-rep-scoped-users.md.
   */
  async list(
    q: ListStockRequestsQueryDto,
    visibleRepIds: string[] | null = null,
  ): Promise<{ items: StockRequest[]; total: number }> {
    // Intersect the caller's filter with what they are allowed to see, rather
    // than letting one key overwrite the other in the object literal. A scoped
    // manager asking for a rep outside their scope gets nothing, not their whole
    // scope — and their filter still applies when the rep IS in it.
    let repFilter: string[] | string | null = null;
    if (visibleRepIds !== null) {
      const allowed = q.repId
        ? visibleRepIds.filter((id) => id === q.repId)
        : visibleRepIds;
      if (allowed.length === 0) return { items: [], total: 0 };
      repFilter = allowed;
    } else if (q.repId) {
      repFilter = q.repId;
    }

    const [items, total] = await this.repo.findAndCount({
      where: {
        ...(q.status ? { status: q.status } : {}),
        ...(repFilter !== null
          ? { repId: Array.isArray(repFilter) ? In(repFilter) : repFilter }
          : {}),
      },
      relations: { items: true },
      order: { createdAt: 'DESC' },
      skip: q.offset ?? 0,
      take: q.limit ?? 25,
    });
    return { items, total };
  }

  async findOne(id: string, user?: AuthenticatedUser): Promise<StockRequest> {
    const row = await this.findOneOrThrow(id);
    if (user && row.repId) await this.repScope.assertCanSeeRep(user, row.repId);
    return row;
  }

  /** The requester's own requests — what the app polls while it waits. */
  async listMine(userId: string, limit = 25): Promise<StockRequest[]> {
    return this.repo.find({
      where: { requesterUser: userId },
      relations: { items: true },
      order: { createdAt: 'DESC' },
      take: limit,
    });
  }

  // ── Decisions (dashboard) ─────────────────────────────────────────────────

  /**
   * Approve, granting either what was asked or less, per line.
   *
   * Approval does NOT move van stock. The goods are still in the warehouse at
   * this point; the van's stock changes when the office posts the transfer
   * ([fulfilWithTransfer] / [attachTransfer]). Moving it here would show stock on
   * a van that is physically empty, and every sale against it would fail at the
   * stock check.
   */
  async approve(
    id: string,
    dto: ApproveStockRequestDto,
    reviewer: AuthenticatedUser,
  ): Promise<StockRequest> {
    await this.assertCan(reviewer, 'canApproveStockRequest', CANNOT_DECIDE);
    const row = await this.findOneOrThrow(id);
    if (row.repId) await this.repScope.assertCanSeeRep(reviewer, row.repId);
    if (row.status !== 'pending') {
      throw new ConflictException(`Request is already ${row.status}`);
    }

    const source = await this.warehouses.findOne({
      where: { whNumber: dto.sourceStoreNumber },
    });
    if (!source) {
      throw new BadRequestException(`Unknown warehouse ${dto.sourceStoreNumber}`);
    }
    if (source.whNumber === row.vanStoreNumber) {
      throw new BadRequestException('Source and destination are the same store');
    }

    const granted = new Map((dto.lines ?? []).map((l) => [l.id, l.approvedBaseQty]));
    const unknown = [...granted.keys()].filter((k) => !row.items.some((i) => i.id === k));
    if (unknown.length) {
      throw new BadRequestException(`Line(s) not on this request: ${unknown.join(', ')}`);
    }

    // The SOURCE store's live stock, re-read at approval — it may have dropped
    // since the request was raised, so a grant is capped against what the depot
    // holds NOW, not what it held then. Base units, keyed by pool.
    const sourceQty = await this.warehouseQtyByPool(
      source.whNumber,
      [...new Set(row.items.map((i) => i.itemNumber))],
    );

    const overSource: string[] = [];
    for (const item of row.items) {
      const asked = Number(item.baseQty);
      // A line the reviewer did not touch is granted in full — approving exactly
      // what was asked is the common case and should need no per-line input.
      const give = granted.has(item.id) ? granted.get(item.id)! : asked;
      if (give > asked) {
        throw new BadRequestException(
          `Cannot approve more than requested for ${item.itemName} (asked ${asked}, granted ${give})`,
        );
      }
      const available = sourceQty.get(`${item.itemNumber}|${item.stockUnitCode ?? ''}`) ?? 0;
      if (give > available + 1e-6) {
        overSource.push(`${item.itemName}: منح ${give} / المتوفر ${available}`);
      }
      item.approvedBaseQty = give.toFixed(3);
    }
    if (overSource.length) {
      throw new BadRequestException({
        message: `الكمية الممنوحة تتجاوز رصيد المستودع ${source.whName ?? source.whNumber}: ${overSource.join('؛ ')}`,
        code: 'STOCK_REQUEST_APPROVE_EXCEEDS_SOURCE',
        store: source.whNumber,
        items: overSource,
      });
    }

    if (row.items.every((i) => Number(i.approvedBaseQty) === 0)) {
      throw new BadRequestException(
        'Every line was zeroed — reject the request instead, so the salesman gets a reason',
      );
    }

    await this.dataSource.transaction(async (m) => {
      await m.save(StockRequestItem, row.items);
      row.status = 'approved';
      row.sourceStoreNumber = source.whNumber;
      row.reviewerUser = reviewer.sub;
      row.decisionNote = dto.note ?? null;
      row.decidedAt = new Date();
      row.approvedBy = reviewer.sub;
      row.approvedAt = row.decidedAt;
      await m.save(StockRequest, row);
    });

    // Tell the ERP what the warehouse now owes this van. Best-effort by design:
    // the outbox retries on its own, and a queue failure must not undo an
    // approval the manager already made.
    await this.erpOutbox.enqueue('VAN_STOCK_REQUEST', row.id);

    await this.announceDecided(row);
    return this.findOneOrThrow(row.id);
  }

  /**
   * Refuse a request — while it is pending, or after approving it as long as the
   * goods have not been transferred.
   *
   * Taking back an approval is safe up to the transfer because approval moves no
   * stock: the goods are still in the warehouse until the office posts or
   * attaches the transfer. After that there is a real voucher behind the request
   * and refusing it would contradict the stock.
   *
   * The approver stays recorded (approvedBy); reviewerUser moves to whoever
   * rejected it, and the salesman is told with the reason.
   */
  async reject(
    id: string,
    reason: string,
    reviewer: AuthenticatedUser,
  ): Promise<StockRequest> {
    await this.assertCan(reviewer, 'canApproveStockRequest', CANNOT_DECIDE);
    const row = await this.findOneOrThrow(id);
    if (row.repId) await this.repScope.assertCanSeeRep(reviewer, row.repId);
    const approvedNotReceived = row.status === 'approved' && !row.transferVoucherNumber;
    if (row.status !== 'pending' && !approvedNotReceived) {
      throw new ConflictException(
        row.status === 'transferred' || row.status === 'received' || row.transferVoucherNumber
          ? `Cannot reject ${row.requestNumber}: the goods were already transferred${
              row.transferVoucherNumber ? ` on voucher ${row.transferVoucherNumber}` : ''
            }.`
          : `Request is already ${row.status}`,
      );
    }
    row.status = 'rejected';
    row.reviewerUser = reviewer.sub;
    row.decisionNote = reason;
    row.decidedAt = new Date();
    await this.repo.save(row);

    await this.announceDecided(row);
    return row;
  }

  /** The requester withdraws their own still-pending request. */
  async cancel(id: string, requesterUserId: string): Promise<StockRequest> {
    const row = await this.findOneOrThrow(id);
    if (row.requesterUser !== requesterUserId) {
      throw new ForbiddenException('You can only cancel your own request');
    }
    if (row.status !== 'pending') {
      throw new ConflictException(`Request is already ${row.status}`);
    }
    row.status = 'cancelled';
    row.decidedAt = new Date();
    await this.repo.save(row);
    return row;
  }

  /**
   * The salesman confirms he received and checked the goods.
   *
   * A confirmation ONLY. The office's transfer already moved the stock
   * ([fulfilWithTransfer] / [attachTransfer]); this records that the person who
   * now holds the goods looked at them. So it is refused until the request is
   * transferred, and a repeated tap (an offline retry) answers with the
   * confirmed request instead of an error.
   */
  async markReceived(id: string, user: AuthenticatedUser): Promise<StockRequest> {
    const row = await this.findOneOrThrow(id);
    if (row.requesterUser !== user.sub) {
      throw new ForbiddenException('Only the requester can confirm receipt');
    }
    if (row.status === 'received') return row;
    if (row.status === 'approved') {
      throw new ConflictException({
        message: `لم يتم تحويل بضاعة الطلب ${row.requestNumber} بعد. أكّد الاستلام بعد أن يحوّلها المستودع ويصلك الإشعار.`,
        code: 'STOCK_REQUEST_NOT_TRANSFERRED',
      });
    }
    if (row.status !== 'transferred') {
      throw new ConflictException(`Cannot confirm a request that is ${row.status}`);
    }

    const [confirmed]: [unknown[], number] = await this.repo.query(
      `UPDATE stock_requests SET status = 'received', received_at = now()
        WHERE id = $1 AND status = 'transferred' AND deleted_at IS NULL
        RETURNING id`,
      [row.id],
    );
    if (confirmed.length === 0) {
      const now = await this.findOneOrThrow(row.id);
      if (now.status === 'received') return now;
      throw new ConflictException(`Cannot confirm a request that is ${now.status}`);
    }

    const approver = row.approvedBy ?? row.reviewerUser;
    if (approver) {
      const rep = row.repId ? await this.reps.findOne({ where: { id: row.repId } }) : null;
      const who = rep?.nameAr ?? rep?.code ?? null;
      await this.notifications.notifyUser(approver, {
        kind: 'stock-request.received',
        titleAr: `أكّد ${who ?? 'المندوب'} استلام بضاعة الطلب ${row.requestNumber}`,
        titleEn: `${who ?? 'The salesman'} confirmed receiving stock request ${row.requestNumber}`,
        refType: 'stock-request',
        refId: row.id,
      });
    }
    this.events.emit('stock-request.received', {
      id: row.id,
      requestNumber: row.requestNumber,
      repId: row.repId,
      status: 'received',
      voucherNumber: row.transferVoucherNumber ?? null,
    });
    return this.findOneOrThrow(row.id);
  }

  async fulfilWithTransfer(
    id: string,
    dto: CreateVoucherDto,
    user: AuthenticatedUser,
  ): Promise<StockRequest> {
    await this.assertCan(user, 'canApproveStockRequest', CANNOT_DECIDE);
    const row = await this.findOneOrThrow(id);
    if (row.repId) await this.repScope.assertCanSeeRep(user, row.repId);

    const voucherNumber = await this.transferOnce(row, {
      ...dto,
      transKind: 'TRANSFER',
      isPosted: true,
    } as CreateVoucherDto);

    await this.notifyLoaded(row, voucherNumber);
    return this.findOneOrThrow(row.id);
  }

  private async transferOnce(row: StockRequest, voucher: CreateVoucherDto): Promise<string> {
    await this.claim(row);
    let voucherNumber: string;
    try {
      voucherNumber = (await this.vouchers.create(voucher)).voucherNumber;
    } catch (e) {
      await this.repo.query(
        `UPDATE stock_requests SET status = 'approved', transferred_at = NULL
          WHERE id = $1 AND status = 'transferred' AND transfer_voucher_number IS NULL`,
        [row.id],
      );
      throw e;
    }
    await this.repo.update({ id: row.id }, { transferVoucherNumber: voucherNumber });
    return voucherNumber;
  }

  private async claim(row: StockRequest): Promise<void> {
    const [claimedRows]: [unknown[], number] = await this.repo.query(
      `UPDATE stock_requests SET status = 'transferred', transferred_at = now()
        WHERE id = $1 AND status = 'approved' AND deleted_at IS NULL
        RETURNING id`,
      [row.id],
    );
    if (claimedRows.length > 0) return;
    const now = await this.repo.findOne({ where: { id: row.id }, withDeleted: true });
    if (now?.status === 'transferred' || now?.status === 'received') throw this.alreadyLoaded(now);
    throw new ConflictException(
      `Stock request ${row.requestNumber} is ${now?.status ?? 'deleted'}, so it cannot be loaded. Only an approved request can.`,
    );
  }

  private alreadyLoaded(row: StockRequest): ConflictException {
    return new ConflictException(
      `Stock request ${row.requestNumber} was already loaded onto the van` +
        (row.transferVoucherNumber ? ` by voucher ${row.transferVoucherNumber}` : '') +
        '. Nothing was transferred again — open that voucher to see what moved.',
    );
  }

  private async notifyLoaded(row: StockRequest, voucherNumber: string): Promise<void> {
    await this.notifications.notifyUser(row.requesterUser, {
      kind: 'stock-request.decided',
      titleAr: `تم تحويل بضاعة الطلب ${row.requestNumber} — سند ${voucherNumber}`,
      titleEn: `Stock request ${row.requestNumber} transferred — voucher ${voucherNumber}`,
      bodyAr: 'تحقّق من البضاعة ثم اضغط «استلمت البضاعة».',
      bodyEn: 'Check the goods, then tap "Received the goods".',
      refType: 'stock-request',
      refId: row.id,
    });
    this.events.emit('stock-request.received', {
      id: row.id,
      requestNumber: row.requestNumber,
      repId: row.repId,
      status: 'transferred',
      voucherNumber,
    });
  }

  // ── Internals ─────────────────────────────────────────────────────────────

  /**
   * Hide a decided request from the queue without destroying it.
   *
   * Only requests that never moved stock — rejected, cancelled, or approved and
   * not yet received. An approved-and-received one is the paperwork behind a
   * real transfer voucher, and hiding it would leave that voucher with nothing
   * explaining why it exists.
   */
  async softDelete(id: string, user: AuthenticatedUser): Promise<{ id: string }> {
    await this.assertCan(user, 'canApproveStockRequest', CANNOT_DECIDE);
    const row = await this.findOneOrThrow(id);
    if (row.repId) await this.repScope.assertCanSeeRep(user, row.repId);
    if (row.status === 'pending') {
      throw new ConflictException(
        'Decide the request first — rejecting it tells the salesman why, deleting it does not.',
      );
    }
    if (row.status === 'received' || row.transferVoucherNumber) {
      throw new ConflictException(
        `Cannot delete ${row.requestNumber}: stock moved against it${
          row.transferVoucherNumber ? ` on voucher ${row.transferVoucherNumber}` : ''
        }.`,
      );
    }
    await this.repo.softDelete(id);

    // An approved request was the salesman's to collect. It now vanishes from
    // their list, so say why rather than leave them looking for it.
    if (row.status === 'approved') {
      await this.notifications.notifyUser(row.requesterUser, {
        kind: 'stock-request.decided',
        titleAr: `تم حذف طلب البضاعة ${row.requestNumber} بعد الموافقة عليه — لن يتم تحميله`,
        titleEn: `Stock request ${row.requestNumber} was deleted after approval — it will not be loaded`,
        refType: 'stock-request',
        refId: row.id,
      });
    }
    return { id };
  }

  /**
   * Record that the office raised the transfer for an approved request.
   *
   * Called when a transfer voucher is posted against a request from the
   * dashboard or the ERP. It closes the request the same way the van's own
   * receipt does — because the goods have already moved, and leaving it open
   * would let [markReceived] raise a SECOND transfer for the same lines.
   */
  async attachTransfer(
    id: string,
    voucherNumber: string,
    user: AuthenticatedUser,
  ): Promise<StockRequest> {
    await this.assertCan(user, 'canApproveStockRequest', CANNOT_DECIDE);
    const row = await this.findOneOrThrow(id);
    if (row.repId) await this.repScope.assertCanSeeRep(user, row.repId);
    await this.assertTransferFits(row, voucherNumber);
    await this.claim(row);
    await this.repo.update({ id: row.id }, { transferVoucherNumber: voucherNumber });
    await this.notifyLoaded(row, voucherNumber);
    return this.findOneOrThrow(row.id);
  }

  /**
   * An existing voucher may close a request only if it really is the load: a
   * TRANSFER into this request's van that no other request already claims.
   * Otherwise the salesman would be told to check goods that never left.
   */
  private async assertTransferFits(row: StockRequest, voucherNumber: string): Promise<void> {
    const [v]: Array<{ trans_kind: string; to_stores: string | null }> = await this.dataSource.query(
      `SELECT h.trans_kind,
              (SELECT string_agg(DISTINCT t.to_store_number, ',')
                 FROM voucher_transactions t WHERE t.voucher_number = h.voucher_number) AS to_stores
         FROM voucher_headers h WHERE h.voucher_number = $1`,
      [voucherNumber],
    );
    if (!v) throw new BadRequestException(`لا يوجد سند بالرقم ${voucherNumber}`);
    if (v.trans_kind !== 'TRANSFER') {
      throw new BadRequestException(`السند ${voucherNumber} ليس سند تحويل`);
    }
    if (!(v.to_stores ?? '').split(',').includes(row.vanStoreNumber)) {
      throw new BadRequestException(
        `السند ${voucherNumber} لا يحوّل إلى فان هذا الطلب (${row.vanStoreNumber})`,
      );
    }
    const [other]: Array<{ request_number: string }> = await this.dataSource.query(
      `SELECT request_number FROM stock_requests
        WHERE transfer_voucher_number = $1 AND id <> $2 AND deleted_at IS NULL`,
      [voucherNumber, row.id],
    );
    if (other) {
      throw new ConflictException(
        `السند ${voucherNumber} مربوط مسبقًا بالطلب ${other.request_number}`,
      );
    }
  }

  /**
   * Per-user capability check.
   *
   * Read from the DATABASE, not from the token's permissions map: a JWT lives
   * for hours, so a permission revoked this morning would keep working until
   * the user happened to log in again. An admin passes everything, which is the
   * same rule the voucher policy uses.
   */
  private async assertCan(
    user: AuthenticatedUser,
    flag: 'canRequestStock' | 'canApproveStockRequest',
    message: string,
  ): Promise<void> {
    // Admins and managers decide as part of running the office; a stock manager
    // holds the explicit flag. (Applies to canApproveStockRequest; canRequestStock
    // is a salesman capability and still needs its own flag on non-admins.)
    if (user.role === 'admin' || user.userType === 'ADMIN') return;
    if (flag === 'canApproveStockRequest' && user.role === 'manager') return;
    const row = await this.users.findOne({ where: { id: user.sub } });
    if (!row?.[flag]) throw new ForbiddenException(message);
  }

  private async findOneOrThrow(id: string): Promise<StockRequest> {
    const row = await this.repo.findOne({ where: { id }, relations: { items: true } });
    if (!row) throw new NotFoundException(`Stock request ${id} not found`);
    return row;
  }

  /**
   * Van stock per pool, keyed `itemNumber|stockUnitCode`.
   *
   * Read straight from the posted-voucher balance ledger — the same source the
   * sale-time stock check uses. A second, cleverer source here would eventually
   * disagree with the one that blocks sales.
   */

  /**
   * Requestable availability per pool for the request UIs to show and for create()
   * to reject an over-request. SUMMED ACROSS ALL non-van depots — a van is sourced
   * from any depot (main store is only the default), so this is the total the item
   * has to give, matching what the dashboard shows. Prefers the ERP's authoritative
   * on-hand; falls back to the local ledger. `storeNumber` is null because this is
   * an aggregate, not one store; the default source depot is chosen at approval.
   */
  /**
   * The MAIN warehouse van loads are requested from. Mirrors MobileService's
   * resolver so the requesting-inventory picker and the ORDER flow agree on the
   * same store: the admin-configured `main_store_number` wins, else the store the
   * ERP flags as main (`is_main`, re-mirrored every sync), else the lowest-numbered
   * depot. Null only when no depot exists at all.
   */
  /** The main store alone, for screens that only need to name it. */
  async mainStore(): Promise<{ storeNumber: string | null; storeName: string | null }> {
    const main = await this.resolveMainStore();
    return { storeNumber: main?.number ?? null, storeName: main?.name ?? null };
  }

  private async resolveMainStore(): Promise<{ number: string; name: string | null } | null> {
    const cfg = await this.settings.findOne({ where: { id: 1 } });
    if (cfg?.mainStoreNumber) {
      const wh = await this.warehouses.findOne({ where: { whNumber: cfg.mainStoreNumber } });
      return { number: cfg.mainStoreNumber, name: wh?.whName ?? null };
    }
    const flagged = await this.warehouses.findOne({ where: { isMain: true, isVan: false } });
    if (flagged) return { number: flagged.whNumber, name: flagged.whName ?? null };
    const depots = await this.warehouses.find({ where: { isVan: false } });
    if (!depots.length) return null;
    const first = [...depots].sort((a, b) =>
      a.whNumber.localeCompare(b.whNumber, undefined, { numeric: true }),
    )[0];
    return { number: first.whNumber, name: first.whName ?? null };
  }

  async mainStoreStock(): Promise<{
    storeNumber: string | null;
    storeName: string | null;
    items: Array<{ itemNumber: string; stockUnitCode: string; qty: number }>;
  }> {
    // Only the MAIN warehouse — not every depot. The requesting-inventory picker
    // must show the main store's own on-hand and ONLY the items it actually
    // carries, so a rep cannot see (or request against) stock sitting in some
    // other depot. Resolves the same main store the ORDER flow uses.
    const main = await this.resolveMainStore();
    if (!main) return { storeNumber: null, storeName: null, items: [] };
    // Live ERP on-hand for the main store — the book of record for QUANTITY. But
    // its snapshot silently drops any SKU it can't map, and on 94 the ERP's
    // item_stock has drifted (items with no item_stock row vanish from /van/stock,
    // others read 0). So it is used for quantity, NOT membership — mirroring
    // getOrderStock (fix 07e8abf), which had this same missing-items bug.
    const live = await this.erpSync
      .liveErpStock({ stockNumber: main.number })
      .catch(() => null);
    const liveQty = new Map<string, number>();
    if (live && live.source === 'erp') {
      for (const r of live.rows) {
        if (r.stockNumber !== main.number) continue;
        const key = `${r.itemNumber}|${r.stockUnitCode ?? ''}`;
        liveQty.set(key, (liveQty.get(key) ?? 0) + r.quantity);
      }
    }

    // The local ledger is the COMPLETE membership for the main store — it never
    // drops an item the live snapshot couldn't map. Base the list on it and
    // overlay the live quantity where we have it (live wins on quantity, and
    // contributes any pool not yet booked locally).
    const ledgerRows: Array<{ item_number: string; stock_unit_code: string | null; qty: string }> =
      await this.dataSource.query(
        `SELECT item_number, stock_unit_code, SUM(qty) AS qty
           FROM item_balance
          WHERE stock_number = $1
          GROUP BY item_number, stock_unit_code`,
        [main.number],
      );

    const agg = new Map<string, { itemNumber: string; stockUnitCode: string; qty: number }>();
    for (const r of ledgerRows) {
      const pool = r.stock_unit_code ?? '';
      agg.set(`${r.item_number}|${pool}`, {
        itemNumber: r.item_number,
        stockUnitCode: pool,
        qty: Number(r.qty) || 0,
      });
    }
    for (const [key, qty] of liveQty) {
      const sep = key.indexOf('|');
      agg.set(key, { itemNumber: key.slice(0, sep), stockUnitCode: key.slice(sep + 1), qty });
    }

    // Zero-qty rows are KEPT. A ledger row for the main store means the store
    // carries the item — it is simply out of it right now, and the picker shows it
    // with a red "بالمستودع: 0" badge so a rep can still raise a request for it.
    // Dropping them made those items indistinguishable from items the main store
    // does not carry at all, which is the only membership signal the picker has.
    return {
      storeNumber: main.number,
      storeName: main.name,
      items: [...agg.values()],
    };
  }

  private async vanQtyByPool(
    storeNumber: string,
    itemNumbers: string[],
  ): Promise<Map<string, number>> {
    if (!itemNumbers.length) return new Map();
    const rows: Array<{ item_number: string; stock_unit_code: string | null; qty: string }> =
      await this.dataSource.query(
        `SELECT item_number, stock_unit_code, qty
           FROM item_balance
          WHERE stock_number = $1 AND item_number = ANY($2::text[])`,
        [storeNumber, itemNumbers],
      );
    return new Map(
      rows.map((r) => [`${r.item_number}|${r.stock_unit_code ?? ''}`, Number(r.qty) || 0]),
    );
  }

  /**
   * On-hand per pool for a WAREHOUSE store (the main store, or an approval's
   * source depot), keyed `${itemNumber}|${stockUnitCode}` in base units — the same
   * shape as vanQtyByPool. Prefers the ERP's authoritative on-hand (the book of
   * record) so a request/approval is validated against real stock, not the local
   * summed-delta ledger, which can drift. Falls back to the local ledger when the
   * ERP is unavailable, and NEVER reads live for a van store (its own sales lag the
   * ERP — that would be the overselling trap), so this is safe for any store.
   */
  private async warehouseQtyByPool(
    storeNumber: string,
    itemNumbers: string[],
  ): Promise<Map<string, number>> {
    if (!itemNumbers.length) return new Map();
    // Base on the local ledger — the COMPLETE on-hand for the store, and the exact
    // figure the dashboard's Stock Balances report shows. On a client whose ERP
    // item_stock has drifted (94: opening stock is booked as movements but
    // item_stock was never rebuilt), the live ERP OMITS the item and reads 0,
    // which would block an approval for stock the report plainly shows. Overlay
    // the live ERP on top where it actually reports the item (a mapped item wins,
    // even at 0), mirroring mainStoreStock (49dc6a7). NEVER read live for a van
    // store — its own sales lag the ERP, which is the overselling trap.
    const ledger = await this.vanQtyByPool(storeNumber, itemNumbers);
    const vans = await this.erpSync.vanStoreNumbers().catch(() => new Set<string>());
    if (vans.has(storeNumber)) return ledger;
    const itemSet = new Set(itemNumbers);
    const live = await this.erpSync.liveErpStock({}).catch(() => null);
    if (live && live.source === 'erp') {
      for (const r of live.rows) {
        if (r.stockNumber !== storeNumber || !itemSet.has(r.itemNumber)) continue;
        ledger.set(`${r.itemNumber}|${r.stockUnitCode}`, r.quantity);
      }
    }
    return ledger;
  }

  /** Every non-van depot's store number — the stores a van load may be sourced from. */
  private async depotStoreNumbers(): Promise<string[]> {
    const depots = await this.warehouses.find({ where: { isVan: false } });
    return depots.map((d) => d.whNumber).filter((n): n is string => !!n);
  }

  /**
   * Requestable availability per pool, SUMMED across ALL non-van depots — not just
   * the default "main store". A van may be sourced from ANY depot at approval, so a
   * request must not be blocked because the nominal main store is empty when the
   * goods sit in another depot (which is exactly what the dashboard shows). Prefers
   * live ERP (the book of record); falls back to the local ledger summed per pool.
   */
  private async depotAvailabilityByPool(
    itemNumbers: string[],
    depots: string[],
  ): Promise<Map<string, number>> {
    if (!itemNumbers.length || depots.length === 0) return new Map();
    const depotSet = new Set(depots);
    const itemSet = new Set(itemNumbers);
    const out = new Map<string, number>();

    // Base on the local ledger summed across the depots — the COMPLETE on-hand,
    // and the figure the Stock Balances report shows. On a client whose ERP
    // item_stock has drifted (94), the live ERP OMITS the item and reads 0, which
    // would reject the CREATE for stock the report plainly shows (the "طلب N /
    // المتوفر 0" rejection). Overlay the live ERP on top where it actually reports
    // the item (a mapped item wins, even at 0), mirroring warehouseQtyByPool and
    // mainStoreStock so create, approve and the report all agree.
    const rows: Array<{ item_number: string; stock_unit_code: string | null; qty: string }> =
      await this.dataSource.query(
        `SELECT item_number, stock_unit_code, SUM(qty) AS qty
           FROM item_balance
          WHERE stock_number = ANY($1::text[]) AND item_number = ANY($2::text[])
          GROUP BY item_number, stock_unit_code`,
        [depots, itemNumbers],
      );
    for (const r of rows) {
      out.set(`${r.item_number}|${r.stock_unit_code ?? ''}`, Number(r.qty) || 0);
    }

    const live = await this.erpSync.liveErpStock({}).catch(() => null);
    if (live && live.source === 'erp') {
      const erp = new Map<string, number>();
      for (const r of live.rows) {
        if (!depotSet.has(r.stockNumber) || !itemSet.has(r.itemNumber)) continue;
        const key = `${r.itemNumber}|${r.stockUnitCode}`;
        erp.set(key, (erp.get(key) ?? 0) + r.quantity);
      }
      // ERP wins per (item, pool) it reports — a healthy ERP still overrides the
      // ledger; a drifted one simply omits the key and the ledger figure stands.
      for (const [key, qty] of erp) out.set(key, qty);
    }
    return out;
  }

  /**
   * SR-000001, SR-000002 …
   *
   * Derived from the current maximum rather than a sequence object so it stays
   * correct if rows are ever imported. Collisions are caught by the unique index
   * on request_number, not prevented here.
   */
  private async nextRequestNumber(): Promise<string> {
    const [row]: Array<{ max: string | null }> = await this.dataSource.query(
      `SELECT MAX(NULLIF(regexp_replace(request_number, '\\D', '', 'g'), '')::bigint)::text AS max
         FROM stock_requests`,
    );
    const next = (Number(row?.max ?? 0) || 0) + 1;
    return `SR-${String(next).padStart(6, '0')}`;
  }

  private async announceRequested(row: StockRequest, rep: Rep): Promise<void> {
    const requester = await this.users.findOne({ where: { id: row.requesterUser } });
    const repName = rep.nameAr ?? requester?.name ?? requester?.userNumber ?? '—';
    const count = row.items.length;

    await this.notifications.notifyManagers(
      {
        kind: 'stock-request.requested',
        titleAr: `طلب بضاعة جديد من ${repName} (${count} صنف)`,
        titleEn: `Stock request from ${repName} (${count} item${count === 1 ? '' : 's'})`,
        bodyAr: row.note ?? undefined,
        bodyEn: row.note ?? undefined,
        refType: 'stock-request',
        refId: row.id,
      },
      row.requesterUser,
    );

    this.events.emit('stock-request.requested', {
      id: row.id,
      requestNumber: row.requestNumber,
      repId: row.repId,
      repName,
      itemCount: count,
      createdAt: row.createdAt,
    });
  }

  private async announceDecided(row: StockRequest): Promise<void> {
    const approved = row.status === 'approved';
    // A partial grant is the case a salesman most needs told plainly — they are
    // planning a route around what is on the van.
    const short = row.items.filter(
      (i) => i.approvedBaseQty != null && Number(i.approvedBaseQty) < Number(i.baseQty),
    ).length;

    await this.notifications.notifyUser(row.requesterUser, {
      kind: 'stock-request.decided',
      titleAr: approved
        ? short > 0
          ? `تمت الموافقة جزئيًا على طلب البضاعة ${row.requestNumber} (${short} صنف بكمية أقل)`
          : `تمت الموافقة على طلب البضاعة ${row.requestNumber}`
        : `تم رفض طلب البضاعة ${row.requestNumber}`,
      titleEn: approved
        ? short > 0
          ? `Stock request ${row.requestNumber} partly approved (${short} line${short === 1 ? '' : 's'} reduced)`
          : `Stock request ${row.requestNumber} approved`
        : `Stock request ${row.requestNumber} rejected`,
      bodyAr: row.decisionNote ?? undefined,
      bodyEn: row.decisionNote ?? undefined,
      refType: 'stock-request',
      refId: row.id,
    });

    this.events.emit('stock-request.decided', {
      id: row.id,
      requestNumber: row.requestNumber,
      status: row.status,
      repId: row.repId,
      requesterUser: row.requesterUser,
      decisionNote: row.decisionNote ?? null,
    });
  }
}
