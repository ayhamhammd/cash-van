import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/**
 * A salesman marked a task done for one day: when, where he stood, and his
 * note. One row per task, rep and day — a repeating task is done day by day,
 * and the phone resending an offline "done" lands on the same row.
 */
@Entity({ name: 'rep_task_completions' })
@Index('uq_rep_task_completions', ['taskId', 'repId', 'day'], { unique: true })
@Index('idx_rep_task_completions_day', ['day'])
export class RepTaskCompletion {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'task_id', type: 'uuid' })
  taskId!: string;

  @Column({ name: 'rep_id', type: 'uuid' })
  repId!: string;

  @Column({ type: 'date' })
  day!: string;

  /** The phone's clock when he tapped "done" (it may upload later). */
  @Column({ name: 'done_at', type: 'timestamptz' })
  doneAt!: Date;

  @Column({ type: 'numeric', precision: 10, scale: 7, nullable: true })
  latitude?: string | null;

  @Column({ type: 'numeric', precision: 10, scale: 7, nullable: true })
  longitude?: string | null;

  @Column({ type: 'text', nullable: true })
  note?: string | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;
}
