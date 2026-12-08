import {
  Column,
  CreateDateColumn,
  DeleteDateColumn,
  Entity,
  Index,
  OneToMany,
  PrimaryGeneratedColumn,
} from 'typeorm';

import { StockRequestItem } from './stock-request-item.entity';

/**
 * pending    — the salesman submitted it; managers see it in the queue
 * approved   — a manager approved it; an ERP transfer is queued for the warehouse
 * rejected   — a manager refused it, either while pending or after approving it
 *              but before the goods were received
 * cancelled  — the requester withdrew it while still pending
 * transferred — the office posted the TRANSFER voucher; THIS moved the van's stock,
 *               and the salesman was told to check the goods
 * received   — the salesman confirmed he checked the goods. A confirmation only:
 *              it moves no stock, the transfer already did
 */
export type StockRequestStatus =
  | 'pending'
  | 'approved'
  | 'rejected'
  | 'cancelled'
  | 'transferred'
  | 'received';

/**
 * A salesman asking for stock to be loaded onto their van.
 *
 * Modelled separately from `approval_requests` rather than as another type on
 * it. That table's contract is "a payload that is executed verbatim on
 * approval", and its status set ends at the decision. A stock request survives
 * its approval — it still has to be dispatched and received — and a manager may
 * approve a different quantity than was asked for, which needs a per-line home.
 */
@Entity({ name: 'stock_requests' })
@Index('idx_stock_requests_status', ['status', 'createdAt'])
@Index('idx_stock_requests_rep', ['repId', 'createdAt'])
export class StockRequest {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  /** Human-facing sequential number, e.g. SR-000042. */
  @Index('idx_stock_requests_number', { unique: true })
  @Column({ name: 'request_number', type: 'text' })
  requestNumber!: string;

  @Column({ type: 'text', default: 'pending' })
  status!: StockRequestStatus;

  /** users.id of the salesman who asked. */
  @Column({ name: 'requester_user', type: 'uuid' })
  requesterUser!: string;

  @Column({ name: 'rep_id', type: 'uuid', nullable: true })
  repId?: string | null;

  /** Destination: the rep's own van store (warehouses.wh_number). */
  @Column({ name: 'van_store_number', type: 'text' })
  vanStoreNumber!: string;

  /**
   * Source warehouse the goods come from. Chosen by the manager at approval
   * time, not by the salesman — the salesman rarely knows which warehouse can
   * actually fill the order.
   */
  @Column({ name: 'source_store_number', type: 'text', nullable: true })
  sourceStoreNumber?: string | null;

  /** Salesman's justification ("running out of the 1L before Thursday"). */
  @Column({ type: 'text', nullable: true })
  note?: string | null;

  /** Whoever made the LAST decision — the approver, or a later rejecter. */
  @Column({ name: 'reviewer_user', type: 'uuid', nullable: true })
  reviewerUser?: string | null;

  /**
   * Who approved it, kept when the approval is later taken back. Only ever set
   * by approve(); a rejection after approval moves reviewerUser, not this.
   */
  @Column({ name: 'approved_by', type: 'uuid', nullable: true })
  approvedBy?: string | null;

  @Column({ name: 'approved_at', type: 'timestamptz', nullable: true })
  approvedAt?: Date | null;

  @Column({ name: 'decision_note', type: 'text', nullable: true })
  decisionNote?: string | null;

  /**
   * The cash-van TRANSFER voucher the office posted for this request. Null until
   * then — this is what moved the stock.
   */
  @Column({ name: 'transfer_voucher_number', type: 'text', nullable: true })
  transferVoucherNumber?: string | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @Column({ name: 'decided_at', type: 'timestamptz', nullable: true })
  decidedAt?: Date | null;

  /** When the office's transfer moved the goods onto the van. */
  @Column({ name: 'transferred_at', type: 'timestamptz', nullable: true })
  transferredAt?: Date | null;

  /** When the salesman confirmed he checked the goods. */
  @Column({ name: 'received_at', type: 'timestamptz', nullable: true })
  receivedAt?: Date | null;

  /**
   * Hidden from the queue, kept in the table.
   *
   * A refused request is evidence — of what a rep asked for and what the office
   * said — so "delete" clears the list without destroying the record. TypeORM
   * excludes these from find() automatically, so no query needs to remember.
   */
  @DeleteDateColumn({ name: 'deleted_at', type: 'timestamptz', nullable: true })
  deletedAt?: Date | null;

  @OneToMany(() => StockRequestItem, (i) => i.request, { cascade: true })
  items!: StockRequestItem[];
}
