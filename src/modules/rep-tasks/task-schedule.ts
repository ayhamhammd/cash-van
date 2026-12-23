/**
 * When a rep's daily task falls due, and for whom — pure, so the rules the
 * phone, the report and the notifications rely on are tested in one place.
 *
 * Days are calendar days in Amman (YYYY-MM-DD): a task "for Tuesday" is
 * Tuesday on the salesman's own clock, whatever zone the server runs in.
 */

export const TASK_SCHEDULES = ['ONCE', 'DAILY', 'WEEKDAYS'] as const;
export type TaskSchedule = (typeof TASK_SCHEDULES)[number];

export interface TaskTiming {
  schedule: TaskSchedule;
  /** ONCE: the day. DAILY / WEEKDAYS: the first day. */
  startDate: string;
  /** Last day for a repeating task; null = open-ended. Ignored for ONCE. */
  endDate?: string | null;
  /** WEEKDAYS only: 0 = Sunday … 6 = Saturday. */
  weekdays?: number[] | null;
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isDay(s: unknown): s is string {
  if (typeof s !== 'string' || !DAY_RE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** The calendar day in Amman at `at`. */
export function ammanDay(at: Date = new Date()): string {
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Amman',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(at);
}

/** 0 = Sunday … 6 = Saturday, for a YYYY-MM-DD day. */
export function weekdayOf(day: string): number {
  return new Date(`${day}T00:00:00Z`).getUTCDay();
}

/** Every day from `from` to `to`, both included. */
export function daysBetween(from: string, to: string): string[] {
  const out: string[] = [];
  const d = new Date(`${from}T00:00:00Z`);
  const end = new Date(`${to}T00:00:00Z`).getTime();
  while (d.getTime() <= end) {
    out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

/** Does the task fall on `day`? */
export function occursOn(t: TaskTiming, day: string): boolean {
  if (day < t.startDate) return false;
  if (t.schedule === 'ONCE') return day === t.startDate;
  if (t.endDate && day > t.endDate) return false;
  if (t.schedule === 'DAILY') return true;
  return (t.weekdays ?? []).includes(weekdayOf(day));
}

/**
 * Why a timing cannot be saved, or null when it can. Messages are the API's
 * 400 text, so they say what to change.
 */
export function timingProblem(t: TaskTiming): string | null {
  if (!TASK_SCHEDULES.includes(t.schedule)) return 'schedule must be ONCE, DAILY or WEEKDAYS';
  if (!isDay(t.startDate)) return 'startDate must be a YYYY-MM-DD day';
  if (t.schedule !== 'ONCE' && t.endDate != null) {
    if (!isDay(t.endDate)) return 'endDate must be a YYYY-MM-DD day';
    if (t.endDate < t.startDate) return 'endDate is before startDate';
  }
  if (t.schedule === 'WEEKDAYS') {
    const w = t.weekdays ?? [];
    if (!w.length) return 'pick at least one weekday';
    if (w.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) return 'weekdays are 0 (Sunday) to 6 (Saturday)';
  }
  return null;
}

/**
 * The reps a task is for. A supervisor limited to some reps who picks "all
 * reps" means all of HIS reps: that is resolved to an explicit list when the
 * task is saved, so `allReps` is only ever true for an unscoped user.
 */
export function resolveTargets(args: {
  allReps: boolean;
  repIds: string[];
  /** null = the user sees every rep. */
  visibleRepIds: string[] | null;
}): { allReps: boolean; repIds: string[] } | { problem: string } {
  const picked = [...new Set(args.repIds)];
  if (args.allReps) {
    if (args.visibleRepIds === null) return { allReps: true, repIds: [] };
    if (!args.visibleRepIds.length) return { problem: 'you have no salesmen assigned' };
    return { allReps: false, repIds: [...args.visibleRepIds] };
  }
  if (!picked.length) return { problem: 'pick at least one salesman, or all salesmen' };
  if (args.visibleRepIds !== null) {
    const outside = picked.filter((id) => !args.visibleRepIds!.includes(id));
    if (outside.length) return { problem: 'a picked salesman is outside your assigned scope' };
  }
  return { allReps: false, repIds: picked };
}

/** Is the task one this user may see (and, unless `allReps` blocks it, edit)? */
export function visibleTo(
  task: { allReps: boolean; repIds: string[] },
  visibleRepIds: string[] | null,
): boolean {
  if (visibleRepIds === null) return true;
  if (task.allReps) return true;
  return task.repIds.some((id) => visibleRepIds.includes(id));
}

/** A scoped user may change a task only when every rep on it is theirs. */
export function editableBy(
  task: { allReps: boolean; repIds: string[] },
  visibleRepIds: string[] | null,
): boolean {
  if (visibleRepIds === null) return true;
  if (task.allReps) return false;
  return task.repIds.every((id) => visibleRepIds.includes(id));
}
