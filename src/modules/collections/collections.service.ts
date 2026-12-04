import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  Between,
  type EntityManager,
  In,
  LessThanOrEqual,
  MoreThanOrEqual,
  Repository,
  type SelectQueryBuilder,
} from 'typeorm';

import { Collection } from './entities/collection.entity';
import { chequeMissing } from './cheque-gaps';
import { Cheque } from './entities/cheque.entity';
import { Rep } from '../reps/entities/rep.entity';
import { Customer } from '../customers/entities/customer.entity';
import { CustomerProximityService } from '../customers/customer-proximity.service';
import { CreateCollectionDto } from './dto/create-collection.dto';
import { UpdateCollectionDto } from './dto/update-collection.dto';
import { ListCollectionsQuery } from './dto/query.dto';
import { BatchDepositDto } from './dto/collection-actions.dto';

/** A collection list row enriched with the customer + salesman display names. */
export type CollectionListItem = Collection & {
  customerName: string | null;
  customerNumber: string | null;
  repName: string | null;
  repCode: string | null;
};

export interface CollectionsSummary {
  date: string;
  totalCollectedFils: number;
  cashFils: number;
  chequeFils: number;
  pendingFils: number;
  overdueChequeFils: number;
}

export interface AgingBuckets {
  asOf: string;
  buckets: { label: string; count: number; amountFils: number }[];
  totalOutstandingFils: number;
}

@Injectable()
export class CollectionsService {
  constructor(
    @InjectRepository(Collection) private readonly collections: Repository<Collection>,
    @InjectRepository(Cheque) private readonly cheques: Repository<Cheque>,
    @InjectRepository(Rep) private readonly reps: Repository<Rep>,
    @InjectRepository(Customer) private readonly customers: Repository<Customer>,
    private readonly proximity: CustomerProximityService,
    private readonly events: EventEmitter2,
  ) {}

  async list(
    q: ListCollectionsQuery,
    visibleRepIds: string[] | null = null,
  ): Promise<{ items: CollectionListItem[]; total: number }> {
    const where: Record<string, unknown> = {};
    if (q.repId) where.repId = q.repId;
    // Scope wins over the caller's filter: a supervisor limited to their own
    // team asking for someone else's rep must get nothing, not that rep's
    // collections. An empty scope means "sees nobody", so In([]) is correct —
    // leaving it unfiltered would show everyone.
    if (visibleRepIds !== null) {
      where.repId = q.repId && !visibleRepIds.includes(q.repId)
        ? In([])
        : In(q.repId ? [q.repId] : visibleRepIds);
    }
    if (q.customerId) where.customerId = q.customerId;
    if (q.method) where.method = q.method;
    if (q.status) where.status = q.status;
    if (q.from && q.to) where.collectedAt = Between(new Date(q.from), new Date(q.to));
    else if (q.from) where.collectedAt = MoreThanOrEqual(new Date(q.from));
    else if (q.to) where.collectedAt = LessThanOrEqual(new Date(q.to));

    const [rows, total] = await this.collections.findAndCount({
      where,
      relations: { cheques: true },
      order: { collectedAt: 'DESC' },
      take: q.limit ?? 25,
      skip: q.offset ?? 0,
    });

    // Batch-load the page's customer + salesman names (one query each).
    const repIds = [...new Set(rows.map((r) => r.repId))];
    const custIds = [...new Set(rows.map((r) => r.customerId))];
    const [reps, custs] = await Promise.all([
      repIds.length ? this.reps.find({ where: { id: In(repIds) } }) : Promise.resolve([]),
      custIds.length ? this.customers.find({ where: { id: In(custIds) } }) : Promise.resolve([]),
    ]);
    const repMap = new Map(reps.map((r) => [r.id, r]));
    const custMap = new Map(custs.map((c) => [c.id, c]));

    const items = rows.map((r): CollectionListItem => {
      const rep = repMap.get(r.repId);
      const cust = custMap.get(r.customerId);
      return Object.assign(r, {
        repName: rep?.nameAr || rep?.nameEn || rep?.code || null,
        repCode: rep?.code ?? null,
        customerName: cust?.nameAr || cust?.customerName || cust?.customerNumber || null,
        customerNumber: cust?.customerNumber ?? null,
      });
    });
    return { items, total };
  }

  async findOne(id: string): Promise<Collection> {
    const c = await this.collections.findOne({
      where: { id },
      relations: { cheques: true },
    });
    if (!c) throw new NotFoundException(`Collection ${id} not found`);
    return c;
  }

  /**
   * Atomic per-warehouse payment (C) counter → "C-<store>-<6 digits>".
   * Reuses voucher_counters with trans_kind='PAYMENT'; the next number always
   * continues from the last saved one (counter increments).
   */
  private async nextCollectionNumber(em: EntityManager, store: string): Promise<string> {
    const rows: Array<{ last_number: string }> = await em.query(
      `INSERT INTO voucher_counters (store_number, trans_kind, last_number)
       VALUES ($1, 'PAYMENT', 1)
       ON CONFLICT (store_number, trans_kind)
       DO UPDATE SET last_number = voucher_counters.last_number + 1
       RETURNING last_number`,
      [store],
    );
    const seq = Number(rows[0]?.last_number ?? 1);
    return `C-${store}-${String(seq).padStart(6, '0')}`;
  }

  /**
   * A collection with the names a detail screen needs.
   *
   * findOne() returns the bare entity, and the LIST endpoint batch-joins names
   * separately — so a detail page built on findOne would show two raw UUIDs
   * where the customer and salesman should be. Enriched here rather than with
   * two more round trips from the browser.
   */
  async detail(id: string): Promise<
    Collection & {
      customerName: string | null;
      customerNumber: string | null;
      repName: string | null;
      repCode: string | null;
    }
  > {
    const c = await this.findOne(id);
    const [rep, cust] = await Promise.all([
      this.reps.findOne({ where: { id: c.repId } }),
      this.customers.findOne({ where: { id: c.customerId } }),
    ]);
    return Object.assign(c, {
      customerName: cust?.nameAr || cust?.customerName || null,
      customerNumber: cust?.customerNumber ?? null,
      repName: rep?.nameAr || rep?.nameEn || null,
      repCode: rep?.code ?? null,
    });
  }

  async create(
    dto: CreateCollectionDto,
    opts: {
      /**
       * Refuse a cheque with no due date. Set for the dashboard, whose form has
       * a date field; NOT for the sync path, where a refusal lands after the
       * salesman has left the shop and takes the money off the books.
       */
      requireChequeDueDate?: boolean;
    } = {},
  ): Promise<Collection> {
    /**
     * A retry must not credit the customer twice.
     *
     * A van posts a collection, the request commits, the connection dies before
     * the response — and the handset, correctly, sends it again. Without this
     * the customer is credited twice for money handed over once, and the only
     * trace is two receipts a day apart in the register.
     *
     * 409 with the original id, because the handset treats a conflict as
     * success: the collection it was retrying does exist, which is exactly what
     * it needed to know. A unique index backs this up — a check that only
     * SELECTs loses the race it exists to win.
     */
    if (dto.clientRef) {
      const seen = await this.collections.findOne({ where: { clientRef: dto.clientRef } });
      if (seen) {
        throw new ConflictException({
          message: 'This collection has already been recorded',
          code: 'duplicate_client_ref',
          collectionId: seen.id,
          collectionNumber: seen.collectionNumber,
        });
      }
    }

    /**
     * A transfer is only worth distinguishing from cash if it can be matched to
     * the bank statement, and the reference is the only thing that matches it.
     * Recording one without is how the money became unreconcilable in the first
     * place — the app was asking the rep for a reference and then throwing it
     * away because the API would not take it.
     */
    if (dto.method === 'transfer' && !dto.transferRef?.trim()) {
      throw new BadRequestException(
        'transferRef is required when method=transfer — a transfer with no bank reference cannot be reconciled',
      );
    }

    const rep = await this.reps.findOne({ where: { id: dto.repId } });
    if (!rep) {
      throw new BadRequestException(`Rep ${dto.repId} not found`);
    }
    if (!(await this.customers.exist({ where: { id: dto.customerId } }))) {
      throw new BadRequestException(`Customer ${dto.customerId} not found`);
    }
    // Location lock: a restricted rep can only record a collection while within
    // the customer's geofence (seeds a missing pin from repLat/repLng). No-op
    // for unrestricted reps / admins.
    await this.proximity.enforce({
      customerId: dto.customerId,
      repLat: dto.repLat,
      repLng: dto.repLng,
    });
    // Resolve the receipt amount: cash uses the sent amount; cheque derives it
    // from the sum of the cheques (each cheque carries its own amount).
    let amount: number;
    if (dto.method === 'cheque') {
      // An older handset sends ONE cheque with no amount of its own — see
      // `cheque` on the DTO. Folded into the list here, carrying the
      // collection's own amount, so the rest of this method has one shape to
      // reason about and the cheque row is written exactly as a new app's is.
      if ((!dto.cheques || dto.cheques.length === 0) && dto.cheque) {
        if (!dto.amount || dto.amount < 1) {
          throw new BadRequestException(
            'amount is required with the single-cheque form (there is no per-cheque amount to total)',
          );
        }
        dto.cheques = [{ ...dto.cheque, amount: dto.amount }];
      }
      if (!dto.cheques || dto.cheques.length === 0) {
        throw new BadRequestException('at least one cheque is required when method=cheque');
      }
      // The ERP refuses a CHECK receipt that cannot identify the cheque, because
      // posting builds the Financial Paper out of the number and the due date
      // and cannot invent either. Refusing here too puts the error in front of
      // the one person who can fix it — the salesman, holding the cheque.
      //
      // That holds for the NUMBER, which the handsets send. It could not hold
      // for the DUE DATE: no handset in the field has a field for it (every
      // cheque on record carries a number and no date), so requiring it here
      // did not prompt the salesman, it stopped him banking the cheque at all.
      // A rejected collection is not a safer collection — the money is in his
      // hand either way, and refusing it only keeps it off the books.
      //
      // So the date is collected late instead of not at all: the receipt
      // dead-letters on the way out (erp-outbox dead-letters it immediately,
      // naming the date as what is missing) and the office completes it from
      // the paper cheque via PATCH /cheques/:id/details, which re-pushes. Make
      // the date required again once the handsets can ask for it.
      //
      // The dashboard is the exception — see `requireChequeDueDate`. Its form
      // has always had a date field; a cheque saved from it without one is a
      // cheque that will dead-letter for no reason but an empty box.
      const unidentified = dto.cheques
        .map((c, i) => {
          const missing = chequeMissing(c).filter(
            (f) => f === 'chequeNumber' || opts.requireChequeDueDate,
          );
          return missing.length ? `cheque ${i + 1}: ${missing.join(', ')}` : null;
        })
        .filter((x): x is string => x !== null);
      if (unidentified.length) {
        throw new BadRequestException(
          `A cheque collection must identify the cheque — ${unidentified.join('; ')}`,
        );
      }
      amount = dto.cheques.reduce((s, c) => s + c.amount, 0);
    } else {
      if (!dto.amount || dto.amount < 1) {
        throw new BadRequestException('amount is required when method=cash');
      }
      amount = dto.amount;
    }

    // Collections are confirmed on creation (both cash-van app and dashboard),
    // so a recorded payment immediately counts and queues to the ERP. The only
    // exception is a cheque whose amount-in-words doesn't match — that must be
    // reconciled first, so the whole receipt stays 'pending' for the queue.
    const hasMismatch =
      dto.method === 'cheque' && (dto.cheques ?? []).some((c) => c.wordsMatch === false);
    const initialStatus = hasMismatch ? 'pending' : 'confirmed';

    const created = await this.collections.manager.transaction(async (em) => {
      // Per-warehouse payment (C) number, keyed off the rep's van store.
      const collectionNumber = await this.nextCollectionNumber(em, rep.code ?? dto.repId);
      const collection = await em.getRepository(Collection).save(
        em.getRepository(Collection).create({
          repId: dto.repId,
          customerId: dto.customerId,
          collectionNumber,
          invoiceId: dto.invoiceId ?? null,
          amount,
          method: dto.method,
          status: initialStatus,
          confirmedAt: initialStatus === 'confirmed' ? new Date() : null,
          collectedAt: dto.collectedAt ? new Date(dto.collectedAt) : new Date(),
          transferRef: dto.method === 'transfer' ? dto.transferRef!.trim() : null,
          clientRef: dto.clientRef ?? null,
          note: dto.note ?? null,
          erpInvoiceNumber: dto.erpInvoiceNumber?.trim() || null,
        }),
      );

      if (dto.method === 'cheque' && dto.cheques) {
        const repo = em.getRepository(Cheque);
        await repo.save(
          dto.cheques.map((c) =>
            repo.create({
              collectionId: collection.id,
              bankName: c.bankName ?? null,
              chequeNumber: c.chequeNumber ?? null,
              payee: c.payee ?? null,
              amount: c.amount,
              amountWords: c.amountWords ?? null,
              dueDate: c.dueDate ?? null,
              ocrConfidence: c.ocrConfidence ?? null,
              wordsMatch: c.wordsMatch ?? true,
              scanSource: c.scanSource ?? 'server',
              imagePath: c.imagePath ?? null,
              scannedAt: c.imagePath ? new Date() : null,
              status: 'pending',
            }),
          ),
        );
      }
      // AR: a confirmed receipt REDUCES what the customer owes. Inside the
      // transaction, for the same reason the voucher path applies a credit sale
      // inside its own: a receipt whose effect on the balance is not recorded is
      // not a receipt.
      if (initialStatus === 'confirmed') {
        await this.applyCollectionToDebt(em, dto.customerId, amount);
      }

      return em.getRepository(Collection).findOneOrFail({
        where: { id: collection.id },
        relations: { cheques: true },
      });
    });

    // Mirror the confirmed receipt to the ERP (best-effort; no-op when ERP off).
    if (created.status === 'confirmed') {
      this.events.emit('erp.collection.confirmed', { collectionId: created.id });
    }
    return created;
  }

  /**
   * Apply a confirmed receipt to the customer's outstanding debt, immediately.
   *
   * THE MISSING HALF OF A PAIR. `VouchersService.applyCreditVoucherToDebt` already
   * moves `total_debt` the moment a credit sale posts, precisely so the balance is
   * right without waiting for the next ERP pull. Collections had no equivalent, so
   * the number only ever went UP between ERP syncs: a rep took money, the customer
   * still showed the full debt, and the credit headroom derived from that balance
   * stayed collapsed until the interval happened to run.
   *
   * On the handset that surfaced as a rep having to leave a customer and come back
   * before a credit sale would be accepted — they had collected the money, the
   * device had counted it, and then the server's untouched figure overwrote it.
   *
   * NOT clamped at zero, unlike the voucher path. That clamp's comment says debt
   * below zero "is a credit note question, and this is not the place to invent an
   * answer" — but a receipt for more than is owed is exactly that question, and the
   * answer the business already gives is that the customer is in credit and may
   * spend it. Clamping here would delete the difference: collect 100 against a debt
   * of 30 and 70 of the customer's money would simply cease to exist.
   *
   * Amount arrives in FILS and `total_debt` is in major units, so it is divided by
   * 1000 — mixing the two would move the balance a thousandfold.
   */
  private async applyCollectionToDebt(
    em: EntityManager,
    customerId: string,
    amountFils: number,
  ): Promise<void> {
    if (!customerId || !amountFils) return;
    const major = (amountFils / 1000).toFixed(3); // exact: fils → JOD with all three decimals
    // One statement, no read-modify-write: two receipts for one customer at once
    // would otherwise both read the old balance and one would overwrite the other,
    // and the number that goes missing is money the customer has already handed over.
    await em.query(
      `UPDATE customers
          SET total_debt = COALESCE(total_debt, 0) - $2::numeric
        WHERE id = $1`,
      [customerId, major],
    );
  }

  async confirm(id: string): Promise<Collection> {
    const collection = await this.findOne(id);
    if (collection.status !== 'pending') {
      throw new ConflictException(`Cannot confirm a collection in status '${collection.status}'`);
    }
    // Block confirm while ANY cheque has an unreconciled words-mismatch.
    if (collection.method === 'cheque') {
      const blocked = (collection.cheques ?? []).some((ch) => !ch.wordsMatch && !ch.reconciledAt);
      if (blocked) {
        throw new ConflictException(
          'A cheque amount-in-words mismatch must be reconciled before confirming',
        );
      }
    }
    // The status change and the balance move together, or neither happens. A
    // receipt that reads 'confirmed' while the customer still shows the full debt
    // is the same defect create had, just reached by a different door: a cheque
    // held back for a words mismatch is confirmed HERE rather than on create.
    await this.collections.manager.transaction(async (em) => {
      collection.status = 'confirmed';
      collection.confirmedAt = new Date();
      await em.getRepository(Collection).save(collection);
      await this.applyCollectionToDebt(em, collection.customerId, Number(collection.amount) || 0);
    });
    // Mirror the confirmed receipt to the ERP (best-effort; no-op when ERP off).
    this.events.emit('erp.collection.confirmed', { collectionId: id });
    return this.findOne(id);
  }

  /**
   * Edit a collection — allowed only while it is still `pending` (not yet
   * confirmed/pushed to the ERP, whose receipts are immutable). Updates the
   * collection fields and, for cheques, the linked cheque record.
   */
  async update(id: string, dto: UpdateCollectionDto): Promise<Collection> {
    const collection = await this.findOne(id);
    if (collection.status !== 'pending') {
      throw new ConflictException(
        `Only a pending collection can be edited (status '${collection.status}')`,
      );
    }
    if (dto.customerId && !(await this.customers.exist({ where: { id: dto.customerId } }))) {
      throw new BadRequestException(`Customer ${dto.customerId} not found`);
    }
    const method = dto.method ?? collection.method;
    const hasExistingCheques = (collection.cheques ?? []).length > 0;
    if (method === 'cheque' && !hasExistingCheques && !dto.cheques) {
      throw new BadRequestException('cheque details are required when method=cheque');
    }

    return this.collections.manager.transaction(async (em) => {
      const chequeRepo = em.getRepository(Cheque);

      // Replace the whole cheque set when `cheques` is provided (simplest, avoids
      // per-row diffing); the receipt amount then follows Σ cheque amounts.
      let amount = dto.amount ?? collection.amount;
      if (dto.cheques) {
        await chequeRepo.delete({ collectionId: id });
        await chequeRepo.save(
          dto.cheques.map((c) =>
            chequeRepo.create({
              collectionId: id,
              bankName: c.bankName ?? null,
              chequeNumber: c.chequeNumber ?? null,
              payee: c.payee ?? null,
              amount: c.amount,
              amountWords: c.amountWords ?? null,
              dueDate: c.dueDate ?? null,
              wordsMatch: c.wordsMatch ?? true,
              status: 'pending',
            }),
          ),
        );
        amount = dto.cheques.reduce((s, c) => s + c.amount, 0);
      }

      if (dto.customerId !== undefined) collection.customerId = dto.customerId;
      if (dto.invoiceId !== undefined) collection.invoiceId = dto.invoiceId ?? null;
      if (dto.method !== undefined) collection.method = dto.method;
      if (dto.collectedAt !== undefined) collection.collectedAt = new Date(dto.collectedAt);
      if (dto.note !== undefined) collection.note = dto.note ?? null;
      collection.amount = amount;
      await em.getRepository(Collection).save(collection);

      return em.getRepository(Collection).findOneOrFail({
        where: { id },
        relations: { cheques: true },
      });
    });
  }

  async batchDeposit(dto: BatchDepositDto): Promise<{ deposited: number; skipped: string[] }> {
    const rows = await this.collections.find({ where: { id: In(dto.collectionIds) } });
    const byId = new Map(rows.map((r) => [r.id, r]));
    const skipped: string[] = [];
    let deposited = 0;
    await this.collections.manager.transaction(async (em) => {
      for (const id of dto.collectionIds) {
        const c = byId.get(id);
        if (!c || c.status !== 'confirmed') {
          skipped.push(id);
          continue;
        }
        c.status = 'deposited';
        c.depositedAt = new Date();
        await em.getRepository(Collection).save(c);
        deposited++;
      }
    });
    return { deposited, skipped };
  }

  /**
   * Totals for the collections screen.
   *
   * With no range it is one UTC day (`date`, default today), as it always was.
   * With `from`/`to` — the same ISO bounds the list is filtered by — it covers
   * exactly the rows the list shows, together with the list's rep and method.
   * The screen used to label these figures "today" while the table under them
   * listed every collection since September; now the two read the same rows.
   */
  async summary(
    date?: string,
    visibleRepIds: string[] | null = null,
    filter: { from?: string; to?: string; repId?: string; method?: string } = {},
  ): Promise<CollectionsSummary> {
    const day = date ?? new Date().toISOString().slice(0, 10);
    const parse = (v: string | undefined, name: string) => {
      if (!v) return undefined;
      const d = new Date(v);
      if (Number.isNaN(d.getTime())) throw new BadRequestException(`${name} is not a date: ${v}`);
      return d;
    };
    const from = parse(filter.from, 'from');
    const to = parse(filter.to, 'to');
    const ranged = from !== undefined || to !== undefined;
    const collectedAt = !ranged
      ? Between(new Date(`${day}T00:00:00.000Z`), new Date(`${day}T23:59:59.999Z`))
      : from && to
        ? Between(from, to)
        : from
          ? MoreThanOrEqual(from)
          : LessThanOrEqual(to!);

    // The rep filter narrows the caller's scope; it never widens it.
    const repIds =
      filter.repId === undefined
        ? visibleRepIds
        : visibleRepIds === null || visibleRepIds.includes(filter.repId)
          ? [filter.repId]
          : [];

    const dayRows = await this.collections.find({
      where: {
        collectedAt,
        ...(filter.method === 'cash' || filter.method === 'cheque' ? { method: filter.method } : {}),
        // In([]) compiles to 0=1, so a scope of nobody sums nothing rather than
        // falling through to the company total.
        ...(repIds === null ? {} : { repId: In(repIds) }),
      },
    });
    const sumBy = (pred: (c: Collection) => boolean) =>
      dayRows.filter(pred).reduce((a, c) => a + c.amount, 0);

    const totalCollectedFils = sumBy((c) => c.status === 'confirmed' || c.status === 'deposited');
    const cashFils = sumBy((c) => c.method === 'cash' && c.status !== 'pending' && c.status !== 'bounced');
    const chequeFils = sumBy((c) => c.method === 'cheque' && c.status !== 'pending' && c.status !== 'bounced');
    const pendingFils = sumBy((c) => c.status === 'pending');

    // Overdue cheques: uncleared, due_date < today.
    const today = new Date().toISOString().slice(0, 10);
    const overdueQb = this.cheques
      .createQueryBuilder('ch')
      .select('COALESCE(SUM(ch.amount),0)', 'sum')
      .where('ch.status = :st', { st: 'pending' })
      .andWhere('ch.due_date IS NOT NULL AND ch.due_date < :today', { today });
    this.scopeCheques(overdueQb, visibleRepIds);
    const overdue = (await overdueQb.getRawOne()) as { sum: string };

    return {
      date: day,
      totalCollectedFils,
      cashFils,
      chequeFils,
      pendingFils,
      overdueChequeFils: Number(overdue.sum),
    };
  }

  /**
   * Restrict a cheque query to cheques taken by the caller's own salesmen.
   *
   * A cheque carries no rep of its own — it hangs off the collection that
   * banked it, and that is the row with the rep. `null` leaves the query alone;
   * an empty scope is "sees nobody" and must return nothing, not everything.
   */
  private scopeCheques(
    qb: SelectQueryBuilder<Cheque>,
    visibleRepIds: string[] | null,
  ): void {
    if (visibleRepIds === null) return;
    qb.innerJoin('collections', 'chc', 'chc.id = ch.collection_id');
    if (visibleRepIds.length === 0) qb.andWhere('1 = 0');
    else qb.andWhere('chc.rep_id IN (:...visibleRepIds)', { visibleRepIds });
  }

  /** Aging of uncleared cheques by days past due_date. */
  async aging(visibleRepIds: string[] | null = null): Promise<AgingBuckets> {
    const today = new Date();
    const todayStr = today.toISOString().slice(0, 10);
    const pendingQb = this.cheques
      .createQueryBuilder('ch')
      .where('ch.status = :st', { st: 'pending' });
    this.scopeCheques(pendingQb, visibleRepIds);
    const pending = await pendingQb.getMany();

    const defs = [
      { label: '0-7', min: 0, max: 7 },
      { label: '8-30', min: 8, max: 30 },
      { label: '31-60', min: 31, max: 60 },
      { label: '60+', min: 61, max: Infinity },
    ];
    const buckets = defs.map((d) => ({ label: d.label, count: 0, amountFils: 0 }));
    let totalOutstandingFils = 0;

    for (const ch of pending) {
      if (!ch.dueDate) continue;
      const due = new Date(`${ch.dueDate}T00:00:00.000Z`);
      const daysOverdue = Math.floor(
        (Date.parse(`${todayStr}T00:00:00.000Z`) - due.getTime()) / 86_400_000,
      );
      if (daysOverdue < 0) continue; // not yet due
      const idx = defs.findIndex((d) => daysOverdue >= d.min && daysOverdue <= d.max);
      if (idx >= 0) {
        buckets[idx].count++;
        buckets[idx].amountFils += ch.amount;
        totalOutstandingFils += ch.amount;
      }
    }
    return { asOf: todayStr, buckets, totalOutstandingFils };
  }
}
