import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { In, IsNull, Repository } from 'typeorm';

import { RepTask } from './entities/rep-task.entity';
import { RepTaskTarget } from './entities/rep-task-target.entity';
import { RepTaskCompletion } from './entities/rep-task-completion.entity';
import { Rep } from '../reps/entities/rep.entity';
import { Customer } from '../customers/entities/customer.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { CompleteRepTaskDto, SaveRepTaskDto } from './dto/rep-task.dto';
import {
  ammanDay,
  daysBetween,
  editableBy,
  isDay,
  occursOn,
  resolveTargets,
  timingProblem,
  visibleTo,
} from './task-schedule';

/** What the dashboard lists: the task, who it is for, and whether you may change it. */
export interface RepTaskView {
  id: string;
  title: string;
  description: string | null;
  customerNumber: string | null;
  customerName: string | null;
  schedule: RepTask['schedule'];
  startDate: string;
  endDate: string | null;
  weekdays: number[];
  allReps: boolean;
  reps: Array<{ id: string; code: string | null; nameAr: string | null }>;
  editable: boolean;
  createdAt: Date;
  updatedAt: Date;
}

/** One task on the salesman's day. */
export interface MyTaskView {
  id: string;
  title: string;
  description: string | null;
  customerNumber: string | null;
  customerName: string | null;
  day: string;
  done: boolean;
  doneAt: Date | null;
  note: string | null;
  updatedAt: Date;
}

export interface TaskReportRow {
  repId: string;
  repCode: string | null;
  repName: string | null;
  day: string;
  total: number;
  done: number;
  tasks: Array<{
    taskId: string;
    title: string;
    customerNumber: string | null;
    customerName: string | null;
    done: boolean;
    doneAt: Date | null;
    latitude: number | null;
    longitude: number | null;
    note: string | null;
  }>;
}

/** The longest stretch the report reads in one go. */
export const REPORT_MAX_DAYS = 93;

/** Socket event the phone listens to, through the event bridge. */
export const REP_TASK_CHANGED = 'rep-task.changed';

type Actor = { sub: string; visibleRepIds: string[] | null };

@Injectable()
export class RepTasksService {
  private readonly logger = new Logger(RepTasksService.name);

  constructor(
    @InjectRepository(RepTask) private readonly tasks: Repository<RepTask>,
    @InjectRepository(RepTaskTarget) private readonly targets: Repository<RepTaskTarget>,
    @InjectRepository(RepTaskCompletion) private readonly completions: Repository<RepTaskCompletion>,
    @InjectRepository(Rep) private readonly reps: Repository<Rep>,
    @InjectRepository(Customer) private readonly customers: Repository<Customer>,
    private readonly notifications: NotificationsService,
    private readonly events: EventEmitter2,
  ) {}

  // ── Office ────────────────────────────────────────────────────────────────

  async list(actor: Actor, opts: { from?: string; to?: string } = {}): Promise<RepTaskView[]> {
    const qb = this.tasks.createQueryBuilder('t').where('t.deleted_at IS NULL');
    // A window narrows to tasks that could fall inside it.
    if (opts.to && isDay(opts.to)) qb.andWhere('t.start_date <= :to', { to: opts.to });
    if (opts.from && isDay(opts.from)) {
      qb.andWhere(
        `((t.schedule = 'ONCE' AND t.start_date >= :from) OR (t.schedule <> 'ONCE' AND (t.end_date IS NULL OR t.end_date >= :from)))`,
        { from: opts.from },
      );
    }
    const rows = await qb.orderBy('t.start_date', 'DESC').addOrderBy('t.created_at', 'DESC').getMany();
    const views = await this.toViews(rows, actor.visibleRepIds);
    return views.filter((v) => visibleTo({ allReps: v.allReps, repIds: v.reps.map((r) => r.id) }, actor.visibleRepIds));
  }

  async create(dto: SaveRepTaskDto, actor: Actor): Promise<RepTaskView> {
    const fields = this.checkTiming(dto);
    const who = this.checkTargets(dto, actor);
    await this.assertCustomer(fields.customerNumber);

    const saved = await this.tasks.save(
      this.tasks.create({ ...fields, allReps: who.allReps, createdByUserId: actor.sub }),
    );
    if (who.repIds.length) {
      await this.targets.save(who.repIds.map((repId) => ({ taskId: saved.id, repId })));
    }
    const reps = await this.repsOf(who);
    await this.announce(saved, reps, 'created');
    const [view] = await this.toViews([saved], actor.visibleRepIds);
    return view;
  }

  async update(id: string, dto: SaveRepTaskDto, actor: Actor): Promise<RepTaskView> {
    const task = await this.loadEditable(id, actor);
    const before = await this.repsOf({ allReps: task.allReps, repIds: await this.targetIds(task.id) });

    const fields = this.checkTiming(dto);
    const who = this.checkTargets(dto, actor);
    await this.assertCustomer(fields.customerNumber);

    Object.assign(task, fields, { allReps: who.allReps });
    const saved = await this.tasks.save(task);
    await this.targets.delete({ taskId: id });
    if (who.repIds.length) {
      await this.targets.save(who.repIds.map((repId) => ({ taskId: id, repId })));
    }

    const after = await this.repsOf(who);
    await this.announce(saved, after, 'updated');
    // Taken off the task: no notification, but their phone drops it now.
    const afterIds = new Set(after.map((r) => r.id));
    for (const r of before) if (!afterIds.has(r.id)) this.signal(r.id, saved.id, 'deleted');

    const [view] = await this.toViews([saved], actor.visibleRepIds);
    return view;
  }

  async remove(id: string, actor: Actor): Promise<{ id: string }> {
    const task = await this.loadEditable(id, actor);
    const reps = await this.repsOf({ allReps: task.allReps, repIds: await this.targetIds(task.id) });
    await this.tasks.softDelete({ id });
    for (const r of reps) this.signal(r.id, id, 'deleted');
    return { id };
  }

  /**
   * Per rep and day: the tasks that fell due and which were done. Days with no
   * task for a rep are left out.
   */
  async report(
    from: string,
    to: string,
    visibleRepIds: string[] | null,
    repId?: string,
  ): Promise<{ from: string; to: string; rows: TaskReportRow[]; total: number; done: number }> {
    if (!isDay(from) || !isDay(to)) throw new BadRequestException('from and to must be YYYY-MM-DD days');
    if (to < from) throw new BadRequestException('to is before from');
    const days = daysBetween(from, to);
    if (days.length > REPORT_MAX_DAYS) {
      throw new BadRequestException(`pick at most ${REPORT_MAX_DAYS} days`);
    }
    if (repId && visibleRepIds !== null && !visibleRepIds.includes(repId)) {
      throw new ForbiddenException('This salesman is outside your assigned scope');
    }

    const tasks = await this.tasks
      .createQueryBuilder('t')
      .where('t.deleted_at IS NULL')
      .andWhere('t.start_date <= :to', { to })
      .andWhere(
        `((t.schedule = 'ONCE' AND t.start_date >= :from) OR (t.schedule <> 'ONCE' AND (t.end_date IS NULL OR t.end_date >= :from)))`,
        { from },
      )
      .getMany();
    const targetRows = tasks.length
      ? await this.targets.find({ where: { taskId: In(tasks.map((t) => t.id)) } })
      : [];
    const targetsByTask = groupBy(targetRows, (r) => r.taskId, (r) => r.repId);

    let reps = await this.reps.find({ where: { isActive: true, deletedAt: IsNull() } });
    if (visibleRepIds !== null) reps = reps.filter((r) => visibleRepIds.includes(r.id));
    if (repId) reps = reps.filter((r) => r.id === repId);

    const done = tasks.length && reps.length
      ? await this.completions
          .createQueryBuilder('c')
          .where('c.task_id IN (:...ids)', { ids: tasks.map((t) => t.id) })
          .andWhere('c.rep_id IN (:...reps)', { reps: reps.map((r) => r.id) })
          .andWhere('c.day BETWEEN :from AND :to', { from, to })
          .getMany()
      : [];
    const doneKey = new Map(done.map((c) => [`${c.taskId}|${c.repId}|${dayText(c.day)}`, c]));
    const names = await this.customerNames(tasks.map((t) => t.customerNumber));

    const rows: TaskReportRow[] = [];
    for (const rep of reps) {
      const mine = tasks.filter((t) => t.allReps || (targetsByTask.get(t.id) ?? []).includes(rep.id));
      if (!mine.length) continue;
      for (const day of days) {
        const due = mine.filter((t) => occursOn(timingOf(t), day));
        if (!due.length) continue;
        const items = due.map((t) => {
          const c = doneKey.get(`${t.id}|${rep.id}|${day}`);
          return {
            taskId: t.id,
            title: t.title,
            customerNumber: t.customerNumber ?? null,
            customerName: t.customerNumber ? names.get(t.customerNumber) ?? null : null,
            done: !!c,
            doneAt: c?.doneAt ?? null,
            latitude: c?.latitude != null ? Number(c.latitude) : null,
            longitude: c?.longitude != null ? Number(c.longitude) : null,
            note: c?.note ?? null,
          };
        });
        rows.push({
          repId: rep.id,
          repCode: rep.code ?? null,
          repName: rep.nameAr ?? null,
          day,
          total: items.length,
          done: items.filter((i) => i.done).length,
          tasks: items,
        });
      }
    }
    rows.sort((a, b) => (a.day === b.day ? (a.repName ?? '').localeCompare(b.repName ?? '') : a.day < b.day ? 1 : -1));
    return {
      from,
      to,
      rows,
      total: rows.reduce((s, r) => s + r.total, 0),
      done: rows.reduce((s, r) => s + r.done, 0),
    };
  }

  // ── Salesman ──────────────────────────────────────────────────────────────

  /** The rep's tasks on a day (default: today in Amman), done or not. */
  async myTasks(repId: string, day: string = ammanDay()): Promise<MyTaskView[]> {
    if (!isDay(day)) throw new BadRequestException('date must be a YYYY-MM-DD day');
    const due = await this.dueFor(repId, day);
    if (!due.length) return [];
    const done = await this.completions.find({
      where: { repId, day, taskId: In(due.map((t) => t.id)) },
    });
    const byTask = new Map(done.map((c) => [c.taskId, c]));
    const names = await this.customerNames(due.map((t) => t.customerNumber));
    return due.map((t) => {
      const c = byTask.get(t.id);
      return {
        id: t.id,
        title: t.title,
        description: t.description ?? null,
        customerNumber: t.customerNumber ?? null,
        customerName: t.customerNumber ? names.get(t.customerNumber) ?? null : null,
        day,
        done: !!c,
        doneAt: c?.doneAt ?? null,
        note: c?.note ?? null,
        updatedAt: t.updatedAt,
      };
    });
  }

  /**
   * Mark done. Idempotent: an offline phone resending the same "done" keeps the
   * first time and place, and the office is told once.
   */
  async complete(repId: string, taskId: string, dto: CompleteRepTaskDto): Promise<MyTaskView> {
    const task = await this.assertDueFor(repId, taskId, dto.day);
    const existing = await this.completions.findOne({ where: { taskId, repId, day: dto.day } });
    if (!existing) {
      const doneAt = dto.doneAt && !Number.isNaN(Date.parse(dto.doneAt)) ? new Date(dto.doneAt) : new Date();
      await this.completions
        .createQueryBuilder()
        .insert()
        .values({
          taskId,
          repId,
          day: dto.day,
          doneAt,
          latitude: dto.latitude != null ? String(dto.latitude) : null,
          longitude: dto.longitude != null ? String(dto.longitude) : null,
          note: dto.note?.trim() || null,
        })
        .orIgnore()
        .execute();
      await this.tellCreator(task, repId).catch((e: unknown) =>
        this.logger.warn(`task done notice failed: ${String(e)}`),
      );
    }
    const [view] = (await this.myTasks(repId, dto.day)).filter((t) => t.id === taskId);
    return view;
  }

  /** He tapped "done" by mistake. */
  async uncomplete(repId: string, taskId: string, day: string): Promise<MyTaskView> {
    await this.assertDueFor(repId, taskId, day);
    await this.completions.delete({ taskId, repId, day });
    const [view] = (await this.myTasks(repId, day)).filter((t) => t.id === taskId);
    return view;
  }

  // ── internals ─────────────────────────────────────────────────────────────

  private checkTiming(dto: SaveRepTaskDto) {
    const timing = {
      schedule: dto.schedule,
      startDate: dto.startDate,
      endDate: dto.schedule === 'ONCE' ? null : dto.endDate ?? null,
      weekdays: dto.schedule === 'WEEKDAYS' ? [...new Set(dto.weekdays ?? [])].sort() : null,
    };
    const problem = timingProblem(timing);
    if (problem) throw new BadRequestException(problem);
    const title = dto.title.trim();
    if (!title) throw new BadRequestException('title is required');
    return {
      ...timing,
      title,
      description: dto.description?.trim() || null,
      customerNumber: dto.customerNumber?.trim() || null,
    };
  }

  private checkTargets(dto: SaveRepTaskDto, actor: Actor) {
    const r = resolveTargets({
      allReps: dto.allReps,
      repIds: dto.repIds ?? [],
      visibleRepIds: actor.visibleRepIds,
    });
    if ('problem' in r) throw new BadRequestException(r.problem);
    return r;
  }

  private async assertCustomer(customerNumber: string | null): Promise<void> {
    if (!customerNumber) return;
    const found = await this.customers.exist({ where: { customerNumber } });
    if (!found) throw new BadRequestException(`Customer ${customerNumber} not found`);
  }

  private async loadEditable(id: string, actor: Actor): Promise<RepTask> {
    const task = await this.tasks.findOne({ where: { id } });
    if (!task) throw new NotFoundException('Task not found');
    const repIds = await this.targetIds(id);
    if (!editableBy({ allReps: task.allReps, repIds }, actor.visibleRepIds)) {
      throw new ForbiddenException('This task includes salesmen outside your assigned scope');
    }
    return task;
  }

  private async targetIds(taskId: string): Promise<string[]> {
    return (await this.targets.find({ where: { taskId } })).map((t) => t.repId);
  }

  private async repsOf(who: { allReps: boolean; repIds: string[] }): Promise<Rep[]> {
    if (who.allReps) return this.reps.find({ where: { isActive: true, deletedAt: IsNull() } });
    if (!who.repIds.length) return [];
    return this.reps.find({ where: { id: In(who.repIds) } });
  }

  /** Tasks (not deleted) for this rep that fall on `day`. */
  private async dueFor(repId: string, day: string): Promise<RepTask[]> {
    const rows = await this.tasks
      .createQueryBuilder('t')
      .leftJoin(RepTaskTarget, 'tt', 'tt.task_id = t.id AND tt.rep_id = :repId', { repId })
      .where('t.deleted_at IS NULL')
      .andWhere('(t.all_reps = true OR tt.rep_id IS NOT NULL)')
      .andWhere('t.start_date <= :day', { day })
      .orderBy('t.created_at', 'ASC')
      .getMany();
    return rows.filter((t) => occursOn(timingOf(t), day));
  }

  private async assertDueFor(repId: string, taskId: string, day: string): Promise<RepTask> {
    if (!isDay(day)) throw new BadRequestException('day must be a YYYY-MM-DD day');
    const task = (await this.dueFor(repId, day)).find((t) => t.id === taskId);
    if (!task) throw new NotFoundException('This task is not yours for that day');
    return task;
  }

  private async customerNames(numbers: Array<string | null | undefined>): Promise<Map<string, string>> {
    const wanted = [...new Set(numbers.filter((n): n is string => !!n))];
    if (!wanted.length) return new Map();
    const rows = await this.customers.find({
      where: { customerNumber: In(wanted) },
      select: { customerNumber: true, nameAr: true, customerName: true },
    });
    return new Map(rows.map((c) => [c.customerNumber, c.nameAr ?? c.customerName ?? c.customerNumber]));
  }

  private async toViews(rows: RepTask[], visibleRepIds: string[] | null): Promise<RepTaskView[]> {
    if (!rows.length) return [];
    const targetRows = await this.targets.find({ where: { taskId: In(rows.map((t) => t.id)) } });
    const repIds = [...new Set(targetRows.map((r) => r.repId))];
    const reps = repIds.length ? await this.reps.find({ where: { id: In(repIds) }, withDeleted: true }) : [];
    const repById = new Map(reps.map((r) => [r.id, r]));
    const byTask = groupBy(targetRows, (r) => r.taskId, (r) => r.repId);
    const names = await this.customerNames(rows.map((t) => t.customerNumber));
    return rows.map((t) => {
      const ids = byTask.get(t.id) ?? [];
      return {
        id: t.id,
        title: t.title,
        description: t.description ?? null,
        customerNumber: t.customerNumber ?? null,
        customerName: t.customerNumber ? names.get(t.customerNumber) ?? null : null,
        schedule: t.schedule,
        startDate: dayText(t.startDate),
        endDate: t.endDate ? dayText(t.endDate) : null,
        weekdays: t.weekdays ?? [],
        allReps: t.allReps,
        reps: ids.map((id) => ({
          id,
          code: repById.get(id)?.code ?? null,
          nameAr: repById.get(id)?.nameAr ?? null,
        })),
        editable: editableBy({ allReps: t.allReps, repIds: ids }, visibleRepIds),
        createdAt: t.createdAt,
        updatedAt: t.updatedAt,
      };
    });
  }

  /** A bell row for each rep's user, plus a socket ping so the phone refreshes and rings. */
  private async announce(task: RepTask, reps: Rep[], action: 'created' | 'updated'): Promise<void> {
    const when = taskWhenAr(task);
    const titleAr = action === 'created' ? 'مهمة جديدة' : 'تم تعديل مهمة';
    const titleEn = action === 'created' ? 'New task' : 'Task updated';
    for (const rep of reps) {
      if (rep.userId) {
        await this.notifications
          .notifyUser(rep.userId, {
            kind: 'rep-task',
            titleAr,
            titleEn,
            bodyAr: when ? `${task.title} — ${when}` : task.title,
            bodyEn: task.title,
            refType: 'rep-task',
            refId: task.id,
          })
          .catch((e: unknown) => this.logger.warn(`task notice for rep ${rep.id} failed: ${String(e)}`));
      }
      this.signal(rep.id, task.id, action, titleAr, task.title);
    }
  }

  private signal(
    repId: string,
    taskId: string,
    action: 'created' | 'updated' | 'deleted',
    titleAr?: string,
    body?: string,
  ): void {
    this.events.emit(REP_TASK_CHANGED, { repId, taskId, action, titleAr: titleAr ?? null, body: body ?? null });
  }

  /** The office user who set the task hears that it is done. */
  private async tellCreator(task: RepTask, repId: string): Promise<void> {
    if (!task.createdByUserId) return;
    const rep = await this.reps.findOne({ where: { id: repId }, withDeleted: true });
    const who = rep?.nameAr ?? rep?.code ?? '';
    await this.notifications.notifyUser(task.createdByUserId, {
      kind: 'rep-task-done',
      titleAr: 'تم إنجاز مهمة',
      titleEn: 'Task done',
      bodyAr: `${who}: ${task.title}`,
      bodyEn: `${rep?.nameEn ?? who}: ${task.title}`,
      refType: 'rep-task',
      refId: task.id,
    });
  }
}

function timingOf(t: RepTask) {
  return {
    schedule: t.schedule,
    startDate: dayText(t.startDate),
    endDate: t.endDate ? dayText(t.endDate) : null,
    weekdays: t.weekdays ?? null,
  };
}

/** A `date` column comes back as 'YYYY-MM-DD' from pg, or a Date in some drivers/tests. */
function dayText(d: string | Date): string {
  return typeof d === 'string' ? d.slice(0, 10) : d.toISOString().slice(0, 10);
}

const WEEKDAY_AR = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];

/** "ليوم 25/12" / "كل يوم" / "كل الأحد والأربعاء" — what the rep's notification says about when. */
export function taskWhenAr(t: {
  schedule: RepTask['schedule'];
  startDate: string | Date;
  weekdays?: number[] | null;
}): string {
  if (t.schedule === 'DAILY') return 'كل يوم';
  if (t.schedule === 'WEEKDAYS') {
    const names = (t.weekdays ?? []).map((d) => WEEKDAY_AR[d]).filter(Boolean);
    return names.length ? `كل ${names.join(' و')}` : '';
  }
  const day = dayText(t.startDate);
  if (day === ammanDay()) return 'اليوم';
  return `ليوم ${day.slice(8, 10)}/${day.slice(5, 7)}`;
}

function groupBy<T, V>(rows: T[], key: (r: T) => string, val: (r: T) => V): Map<string, V[]> {
  const m = new Map<string, V[]>();
  for (const r of rows) {
    const k = key(r);
    const list = m.get(k);
    if (list) list.push(val(r));
    else m.set(k, [val(r)]);
  }
  return m;
}
