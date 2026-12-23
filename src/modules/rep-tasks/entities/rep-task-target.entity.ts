import { Entity, PrimaryColumn } from 'typeorm';

/** One salesman a task is for, when it is not for all of them. */
@Entity({ name: 'rep_task_targets' })
export class RepTaskTarget {
  @PrimaryColumn({ name: 'task_id', type: 'uuid' })
  taskId!: string;

  @PrimaryColumn({ name: 'rep_id', type: 'uuid' })
  repId!: string;
}
