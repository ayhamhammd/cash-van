import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, Repository } from 'typeorm';

import { Cheque } from './entities/cheque.entity';
import { Collection } from './entities/collection.entity';
import { Rep } from '../reps/entities/rep.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { ListChequesQuery } from './dto/query.dto';
import {
  ReconcileChequeDto,
  UpdateChequeDetailsDto,
} from './dto/collection-actions.dto';
import { ErpHttpClient } from '../erp-sync/erp-http.client';
import { ErpOutboxService } from '../erp-sync/erp-outbox.service';
import { UserContextService } from '../../common/context/user-context.service';
import { filsToJod } from '../../common/utils/currency.util';

/** What became of the ERP receipt after a cheque's details were completed. */
export interface ChequeErpOutcome {
  action:
    | 'queued'
    | 'already_queued'
    | 'already_posted'
    | 'retried'
    /** The ERP already had the receipt; its missing Financial Paper was registered. */
    | 'paper_attached';
  status: 'pending' | 'posted' | 'failed' | 'dead_letter';
  erpRef?: string;
  /** Why it is still not in the ERP, or what to do instead. */
  message?: string;
}

/**
 * What marking a cheque bounced did. Returned beside the cheque so the office
 * sees whether the ERP still needs a hand.
 */
export interface ChequeBounceOutcome {
  /** True when the cheque was already bounced: nothing was done again. */
  alreadyBounced: boolean;
  /** The receipt it belongs to is now bounced (every cheque on it has). */
  collectionBounced: boolean;
  /** Put back on the customer's debt, in fils (0 when the receipt never lowered it). */
  reversedFils: number;
  /**
   * The ERP side:
   * - `not_sent`: the receipt never reached the ERP and now never will.
   * - `posted`: the ERP has the receipt — bounce the paper there too, or the
   *   next balance pull brings the old figure back.
   * - `partial`: one cheque of several bounced; the ERP receipt is untouched.
   * - `none`: no ERP receipt involved (pending receipt, or ERP off).
   */
  erp: 'not_sent' | 'posted' | 'partial' | 'none';
}

@Injectable()
export class ChequesService {
  private readonly logger = new Logger('Cheques');

  constructor(
    @InjectRepository(Cheque) private readonly cheques: Repository<Cheque>,
    private readonly userCtx: UserContextService,
    private readonly outbox: ErpOutboxService,
    private readonly erp: ErpHttpClient,
    private readonly notifications: NotificationsService,
  ) {}

  async list(q: ListChequesQuery): Promise<Cheque[]> {
    const qb = this.cheques.createQueryBuilder('ch').orderBy('ch.due_date', 'ASC');
    if (q.status) qb.andWhere('ch.status = :s', { s: q.status });
    if (q.dueFrom) qb.andWhere('ch.due_date >= :df', { df: q.dueFrom });
    if (q.dueTo) qb.andWhere('ch.due_date <= :dt', { dt: q.dueTo });
    return qb.getMany();
  }

  /** Cheques needing manager review: words mismatch and not yet reconciled. */
  async reconcileQueue(): Promise<Cheque[]> {
    return this.cheques
      .createQueryBuilder('ch')
      .where('ch.words_match = FALSE')
      .andWhere('ch.reconciled_at IS NULL')
      .orderBy('ch.created_at', 'ASC')
      .getMany();
  }

  async reconcile(id: string, dto: ReconcileChequeDto): Promise<Cheque> {
    const ch = await this.getOne(id);
    ch.amount = dto.amount;
    if (dto.amountWords !== undefined) ch.amountWords = dto.amountWords;
    if (dto.bankName !== undefined) ch.bankName = dto.bankName;
    if (dto.chequeNumber !== undefined) ch.chequeNumber = dto.chequeNumber;
    if (dto.dueDate !== undefined) ch.dueDate = dto.dueDate;
    ch.wordsMatch = true; // manager confirmed the correct value
    ch.reconciledAt = new Date();
    ch.reconciledBy = this.userCtx.getUserId();
    return this.cheques.save(ch);
  }

  /**
   * Supply what the handset never captured, then push the receipt again.
   *
   * The ERP refuses a CHECK receipt that cannot name its cheque (number AND due
   * date), and the handsets send no due date at all. The collection is already
   * recorded here and the money is real; what is missing is two fields the
   * office can read off the paper cheque. Writing them is only half the job —
   * the receipt is sitting in the outbox marked failed, and nothing retries a
   * dead-lettered row on its own.
   *
   * The outcome is reported rather than assumed, because "saved" and "the ERP
   * now has it" are different facts and the office needs the second one. A
   * receipt the ERP already posted is NOT re-pushed: it is idempotent on
   * externalId, so a retry would return the existing voucher and change
   * nothing. Those need their Financial Paper attached on the ERP side.
   */
  async updateDetails(
    id: string,
    dto: UpdateChequeDetailsDto,
  ): Promise<{ cheque: Cheque; erp: ChequeErpOutcome }> {
    if (
      dto.dueDate === undefined &&
      dto.chequeNumber === undefined &&
      dto.bankName === undefined
    ) {
      throw new BadRequestException('Supply at least one cheque detail to update.');
    }
    const ch = await this.getOne(id);
    if (dto.dueDate !== undefined) ch.dueDate = dto.dueDate;
    if (dto.chequeNumber !== undefined) ch.chequeNumber = dto.chequeNumber;
    if (dto.bankName !== undefined) ch.bankName = dto.bankName;
    const saved = await this.cheques.save(ch);
    return { cheque: saved, erp: await this.repushReceipt(saved) };
  }

  /**
   * Re-push the collection this cheque belongs to, and say what happened.
   *
   * Only a failed or dead-lettered receipt is retried. A pending one is already
   * on its way and re-queueing it would just reset its backoff; a posted one is
   * in the ERP and cannot be changed by pushing again.
   */
  private async repushReceipt(ch: Cheque): Promise<ChequeErpOutcome> {
    const row = await this.outbox.findFor('PAYMENT', ch.collectionId);
    if (!row) {
      await this.outbox.enqueue('PAYMENT', ch.collectionId);
      return { action: 'queued', status: 'pending' };
    }
    if (row.status === 'posted') return this.attachPaper(ch, row.resultRef ?? undefined);
    if (row.status === 'pending') {
      return { action: 'already_queued', status: 'pending' };
    }
    // failed | dead_letter — push it now so the office sees the result here,
    // rather than waiting a drain interval to find out it failed again.
    const after = await this.outbox.retry(row.id);
    return {
      action: 'retried',
      status: after.status,
      erpRef: after.resultRef ?? undefined,
      message: after.status === 'posted' ? undefined : (after.error ?? undefined),
    };
  }

  /**
   * Register the paper for a receipt the ERP already posted.
   *
   * These are the cheques that went out before either side could name them: the
   * ERP holds a posted voucher with the money correctly booked and no paper
   * behind it, so the cheque cannot be chased, cleared or bounced and the bank
   * run cannot list it. Re-pushing the receipt does nothing — it is idempotent
   * on externalId — so the paper is attached directly instead.
   *
   * The ERP side deliberately posts NO journal for this: the original voucher
   * already debited the cheque box and credited the customer, and posting the
   * paper's own entry on top would credit that customer twice for one cheque.
   *
   * Needs the due date, which is the whole reason the office is on this screen.
   * Refusing early keeps the ERP's error out of it: "dueDate is required" from
   * a repair endpoint reads like a bug in the repair.
   */
  private async attachPaper(
    ch: Cheque,
    erpRef: string | undefined,
  ): Promise<ChequeErpOutcome> {
    const due = ch.dueDate?.toString().slice(0, 10);
    const number = ch.chequeNumber?.trim();
    if (!number || !due) {
      return {
        action: 'already_posted',
        status: 'posted',
        erpRef,
        message:
          'The ERP already posted this receipt. Supply the cheque number AND due date ' +
          'to register its Financial Paper.',
      };
    }
    try {
      const res = await this.erp.post(
        'receipts/attach-paper',
        {
          externalId: ch.collectionId,
          checkNumber: number,
          checkDueDate: due,
          ...(ch.bankName?.trim() ? { checkBankName: ch.bankName.trim() } : {}),
        },
        `${ch.collectionId}-PAPER`,
      );
      if (!res.ok) {
        return {
          action: 'already_posted',
          status: 'posted',
          erpRef,
          message: `The receipt is posted, but its Financial Paper could not be registered: ${res.error}`,
        };
      }
      return {
        action: 'paper_attached',
        status: 'posted',
        erpRef,
        message: 'The ERP already held this receipt; its Financial Paper is now registered.',
      };
    } catch (e) {
      // A repair that cannot reach the ERP is not a failed edit — the cheque
      // details are saved either way, and the office can run this again.
      return {
        action: 'already_posted',
        status: 'posted',
        erpRef,
        message: `The receipt is posted, but the ERP could not be reached to register its paper: ${
          e instanceof Error ? e.message : String(e)
        }`,
      };
    }
  }

  async markCleared(id: string): Promise<Cheque> {
    const ch = await this.getOne(id);
    ch.status = 'cleared';
    return this.cheques.save(ch);
  }

  /**
   * The bank returned the cheque. Undo what the receipt did, in one transaction:
   *
   * - the cheque is bounced;
   * - its receipt is bounced once every cheque on it is (the «راجعة» tab counts
   *   receipts, and a bounced receipt drops out of the rep's cheque totals);
   * - the cheque's amount goes back on the customer's debt — only if the receipt
   *   had lowered it (confirmed or deposited; a pending one never did);
   * - a receipt the ERP has not taken yet is stopped, so it never posts.
   *
   * The rep is told after the commit. A second call changes nothing.
   *
   * A receipt the ERP already posted cannot be reversed from here: the ERP has
   * no API for it. The outcome says so (`erp: 'posted'`), and the paper has to
   * be bounced in the ERP — until then the next balance pull restores the
   * ERP's lower figure.
   */
  async markBounced(id: string): Promise<Cheque & { bounce: ChequeBounceOutcome }> {
    const result = await this.cheques.manager.transaction((em) => this.bounceIn(em, id));
    if (!result.outcome.alreadyBounced) await this.notifyRepOfBounce(result.cheque, result.collection);
    return { ...result.cheque, bounce: result.outcome };
  }

  private async bounceIn(
    em: EntityManager,
    id: string,
  ): Promise<{ cheque: Cheque; collection: Collection | null; outcome: ChequeBounceOutcome }> {
    // Locked: two clicks at once must not put the amount back twice.
    const ch = await em.getRepository(Cheque).findOne({
      where: { id },
      lock: { mode: 'pessimistic_write' },
    });
    if (!ch) throw new NotFoundException(`Cheque ${id} not found`);
    const col = await em.getRepository(Collection).findOne({
      where: { id: ch.collectionId },
      lock: { mode: 'pessimistic_write' },
    });
    if (ch.status === 'bounced') {
      return {
        cheque: ch,
        collection: col,
        outcome: { alreadyBounced: true, collectionBounced: col?.status === 'bounced', reversedFils: 0, erp: 'none' },
      };
    }
    if (ch.status === 'cancelled') {
      throw new BadRequestException('A cancelled cheque cannot bounce');
    }

    ch.status = 'bounced';
    await em.getRepository(Cheque).save(ch);
    if (!col) {
      return {
        cheque: ch,
        collection: null,
        outcome: { alreadyBounced: false, collectionBounced: false, reversedFils: 0, erp: 'none' },
      };
    }

    // The receipt lowered the debt on confirm; a pending one has not yet.
    const movedDebt = col.status === 'confirmed' || col.status === 'deposited';
    const reversedFils = movedDebt ? Number(ch.amount) || 0 : 0;
    if (reversedFils > 0) {
      // One statement, no read-modify-write — the mirror of applyCollectionToDebt.
      await em.query(
        `UPDATE customers SET total_debt = COALESCE(total_debt, 0) + $2::numeric WHERE id = $1`,
        [col.customerId, (reversedFils / 1000).toFixed(3)],
      );
    }

    const others = await em.getRepository(Cheque).find({ where: { collectionId: col.id } });
    const allBounced = others.every((c) => c.id === ch.id || c.status === 'bounced');
    if (allBounced && col.status !== 'bounced') {
      col.status = 'bounced';
      await em.getRepository(Collection).save(col);
    }

    let erp: ChequeBounceOutcome['erp'] = 'none';
    if (movedDebt) {
      const rows: Array<{ id: string; status: string }> = await em.query(
        `SELECT id, status FROM erp_outbox WHERE kind = 'PAYMENT' AND ref = $1`,
        [col.id],
      );
      const mirrored: unknown[] = await em.query(
        `SELECT 1 FROM erp_id_map WHERE entity = 'receipt' AND local_id = $1 LIMIT 1`,
        [col.id],
      );
      const posted = rows.some((r) => r.status === 'posted') || mirrored.length > 0;
      if (!allBounced) {
        erp = rows.length || mirrored.length ? 'partial' : 'none';
      } else if (posted) {
        erp = 'posted';
      } else if (rows.length) {
        // Not in the ERP yet: stop it for good. The drain also refuses a bounced
        // receipt (buildPayment), in case it was mid-flight.
        await em.query(
          `UPDATE erp_outbox
              SET status = 'dead_letter', error = $2
            WHERE kind = 'PAYMENT' AND ref = $1 AND status <> 'posted'`,
          [col.id, 'Cheque bounced before it reached the ERP — not sent.'],
        );
        erp = 'not_sent';
      }
    }

    return {
      cheque: ch,
      collection: col,
      outcome: { alreadyBounced: false, collectionBounced: allBounced, reversedFils, erp },
    };
  }

  /** Tell the rep who took the cheque. Never fails the bounce. */
  private async notifyRepOfBounce(ch: Cheque, col: Collection | null): Promise<void> {
    if (!col?.repId) return;
    try {
      const rep = await this.cheques.manager.getRepository(Rep).findOne({ where: { id: col.repId } });
      if (!rep?.userId) return;
      const amount = filsToJod(ch.amount);
      const no = ch.chequeNumber ? ` ${ch.chequeNumber}` : '';
      await this.notifications.notifyUser(rep.userId, {
        kind: 'cheque.bounced',
        titleAr: `شيك راجع${no}`,
        titleEn: `Cheque bounced${no}`,
        bodyAr: `رجع الشيك بقيمة ${amount} د.أ وأُضيف المبلغ إلى رصيد العميل.`,
        bodyEn: `The cheque for ${amount} JOD bounced; the amount is back on the customer's balance.`,
        refType: 'collection',
        refId: col.id,
      });
    } catch (e) {
      this.logger.warn(`bounce notification failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** Bank clearing list as CSV: bank, cheque#, payee, amount(JOD), due_date. */
  async exportBankCsv(): Promise<string> {
    const rows = await this.cheques.find({ where: { status: 'pending' }, order: { dueDate: 'ASC' } });
    const header = 'bank_name,cheque_number,payee,amount_jod,due_date';
    const lines = rows.map((c) =>
      [
        csv(c.bankName),
        csv(c.chequeNumber),
        csv(c.payee),
        filsToJod(c.amount),
        csv(c.dueDate),
      ].join(','),
    );
    return [header, ...lines].join('\n');
  }

  private async getOne(id: string): Promise<Cheque> {
    const ch = await this.cheques.findOne({ where: { id } });
    if (!ch) throw new NotFoundException(`Cheque ${id} not found`);
    return ch;
  }
}

function csv(v: string | null | undefined): string {
  if (v == null) return '';
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
