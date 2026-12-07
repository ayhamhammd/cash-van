import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

import type { StoreOrderLineIn } from '../store-order-mapping';

/**
 * An order a customer placed in the store app, and the ORDER voucher it became
 * for the customer's salesman (docs/SPEC-store-app.md). Its status is read from
 * the voucher (store-order-mapping.ts), never stored, so it cannot drift.
 */
@Entity({ name: 'store_orders' })
export class StoreOrder {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  /** The store's own order id — the idempotency key of the forward. */
  @Index('uq_store_orders_store_order_id', { unique: true })
  @Column({ name: 'store_order_id', type: 'text' })
  storeOrderId!: string;

  /** What the customer sees in the app, e.g. 10045. */
  @Column({ name: 'store_order_number', type: 'text' })
  storeOrderNumber!: string;

  @Column({ name: 'customer_number', type: 'text' })
  customerNumber!: string;

  /** The salesman it went to (the customer's salesman when it arrived). */
  /** An order from an app customer VanFlow does not know yet: it went under "عميل المتجر" (§10). */
  @Column({ name: 'app_customer_id', type: 'uuid', nullable: true })
  appCustomerId!: string | null;

  @Column({ name: 'rep_id', type: 'uuid', nullable: true })
  repId?: string | null;

  @Column({ name: 'voucher_id', type: 'uuid', nullable: true })
  voucherId?: string | null;

  @Column({ name: 'voucher_number', type: 'text', nullable: true })
  voucherNumber?: string | null;

  /** The store's order total, JOD major — what the customer was shown. */
  @Column({ type: 'numeric', precision: 14, scale: 3, default: 0 })
  total!: string;

  @Column({ name: 'customer_note', type: 'text', nullable: true })
  customerNote?: string | null;

  /** The delivery address as the customer gave it, one line. */
  @Column({ type: 'text', nullable: true })
  address?: string | null;

  /** The delivery point the phone gave on the confirmation screen (§12), when it had one. */
  @Column({ name: 'delivery_latitude', type: 'numeric', precision: 10, scale: 7, nullable: true })
  deliveryLatitude?: string | null;

  @Column({ name: 'delivery_longitude', type: 'numeric', precision: 10, scale: 7, nullable: true })
  deliveryLongitude?: string | null;

  /** The lines as the store sent them (store prices), kept for the record. */
  @Column({ type: 'jsonb', default: () => "'[]'::jsonb" })
  lines!: StoreOrderLineIn[];

  @Column({ name: 'cancelled_at', type: 'timestamptz', nullable: true })
  cancelledAt?: Date | null;

  /** 'customer' (from the app) or the office user's id. */
  @Column({ name: 'cancelled_by', type: 'text', nullable: true })
  cancelledBy?: string | null;

  @Column({ name: 'cancel_reason', type: 'text', nullable: true })
  cancelReason?: string | null;

  /** The salesman (or office) last changed the lines before confirming (§8). */
  @Column({ name: 'edited_at', type: 'timestamptz', nullable: true })
  editedAt?: Date | null;

  @Column({ name: 'edit_count', type: 'integer', default: 0 })
  editCount!: number;

  /** The store has not yet taken the latest lines (edit, VanFlow offers, a different sale): retried every minute. */
  @Column({ name: 'push_pending', type: 'boolean', default: false })
  pushPending!: boolean;

  /** Why the lines changed: 'offers' | 'edited' | 'delivered'. */
  @Column({ name: 'push_reason', type: 'text', nullable: true })
  pushReason?: string | null;

  @Column({ name: 'push_attempts', type: 'integer', default: 0 })
  pushAttempts!: number;

  @Column({ name: 'push_error', type: 'text', nullable: true })
  pushError?: string | null;

  @Column({ name: 'pushed_at', type: 'timestamptz', nullable: true })
  pushedAt?: Date | null;

  /** The SALE that delivered it (one-tap deliver, or finished in the cart). */
  @Column({ name: 'sale_voucher_number', type: 'text', nullable: true })
  saleVoucherNumber?: string | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}
