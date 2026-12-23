import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from '../../../common/entities/base.entity';
import type { TaskSchedule } from '../task-schedule';

/**
 * A task the office gives salesmen for a day — once, every day, or on chosen
 * weekdays. Who it is for: every rep (`allReps`) or the rows in
 * rep_task_targets. See task-schedule.ts for the rules.
 */
@Entity({ name: 'rep_tasks' })
@Index('idx_rep_tasks_start', ['startDate'])
export class RepTask extends BaseEntity {
  @Column({ type: 'text' })
  title!: string;

  @Column({ type: 'text', nullable: true })
  description?: string | null;

  /** Optional: the shop the task is about; the phone opens its card from the task. */
  @Column({ name: 'customer_number', type: 'text', nullable: true })
  customerNumber?: string | null;

  @Column({ type: 'text', default: 'ONCE' })
  schedule!: TaskSchedule;

  @Column({ name: 'start_date', type: 'date' })
  startDate!: string;

  @Column({ name: 'end_date', type: 'date', nullable: true })
  endDate?: string | null;

  /** WEEKDAYS: 0 = Sunday … 6 = Saturday. */
  @Column({ type: 'int', array: true, nullable: true })
  weekdays?: number[] | null;

  @Column({ name: 'all_reps', type: 'boolean', default: false })
  allReps!: boolean;

  @Column({ name: 'created_by_user_id', type: 'uuid', nullable: true })
  createdByUserId?: string | null;
}
