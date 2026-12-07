import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

/**
 * A store-app customer VanFlow does not know yet: signed up in the app on their
 * own, matched no customer by phone, and picked a salesman
 * (docs/SPEC-store-app.md §10). Converted = the salesman created them as a
 * real customer; from then on their orders go under that customer.
 */
@Entity({ name: 'store_app_customers' })
export class StoreAppCustomer {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  /** The store's user id — one row per app account. */
  @Index('uq_store_app_customers_user', { unique: true })
  @Column({ name: 'store_user_id', type: 'text' })
  storeUserId!: string;

  @Column({ type: 'text' })
  name!: string;

  @Column({ type: 'text' })
  phone!: string;

  @Column({ type: 'text', nullable: true })
  address!: string | null;

  @Column({ type: 'text', nullable: true })
  city!: string | null;

  @Column({ type: 'numeric', precision: 10, scale: 7, nullable: true })
  latitude!: string | null;

  @Column({ type: 'numeric', precision: 10, scale: 7, nullable: true })
  longitude!: string | null;

  /** The salesman the customer picked. */
  @Column({ name: 'rep_id', type: 'uuid', nullable: true })
  repId!: string | null;

  /** Set once the salesman created them as a real customer. */
  @Column({ name: 'customer_id', type: 'uuid', nullable: true })
  customerId!: string | null;

  @Column({ name: 'converted_at', type: 'timestamptz', nullable: true })
  convertedAt!: Date | null;

  @Column({ name: 'converted_by', type: 'uuid', nullable: true })
  convertedBy!: string | null;

  /** When the salesman was told this customer keeps ordering and is worth creating (§11). */
  @Column({ name: 'suggested_at', type: 'timestamptz', nullable: true })
  suggestedAt!: Date | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}
