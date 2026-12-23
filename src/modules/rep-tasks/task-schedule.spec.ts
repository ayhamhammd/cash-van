import {
  ammanDay,
  daysBetween,
  editableBy,
  isDay,
  occursOn,
  resolveTargets,
  timingProblem,
  visibleTo,
  weekdayOf,
} from './task-schedule';
import { taskWhenAr } from './rep-tasks.service';

describe('occursOn', () => {
  it('ONCE: only its day', () => {
    const t = { schedule: 'ONCE' as const, startDate: '2026-12-23', endDate: '2027-01-30' };
    expect(occursOn(t, '2026-12-23')).toBe(true);
    expect(occursOn(t, '2026-12-24')).toBe(false);
    expect(occursOn(t, '2026-12-22')).toBe(false);
  });

  it('DAILY: from start, up to and including end', () => {
    const t = { schedule: 'DAILY' as const, startDate: '2026-12-23', endDate: '2026-12-25' };
    expect(daysBetween('2026-12-22', '2026-12-26').filter((d) => occursOn(t, d))).toEqual([
      '2026-12-23',
      '2026-12-24',
      '2026-12-25',
    ]);
  });

  it('DAILY with no end keeps going', () => {
    expect(occursOn({ schedule: 'DAILY', startDate: '2026-12-01' }, '2027-06-01')).toBe(true);
  });

  it('WEEKDAYS: only the picked days of the week', () => {
    // 2026-12-27 is a Sunday (0), 2026-12-30 a Wednesday (3).
    const t = { schedule: 'WEEKDAYS' as const, startDate: '2026-12-23', weekdays: [0, 3] };
    expect(daysBetween('2026-12-23', '2026-12-31').filter((d) => occursOn(t, d))).toEqual([
      '2026-12-23',
      '2026-12-27',
      '2026-12-30',
    ]);
  });
});

describe('days', () => {
  it('weekdayOf counts from Sunday', () => {
    expect(weekdayOf('2026-12-27')).toBe(0);
    expect(weekdayOf('2026-12-26')).toBe(6);
  });

  it('isDay rejects impossible dates', () => {
    expect(isDay('2026-02-30')).toBe(false);
    expect(isDay('2026-12-23')).toBe(true);
    expect(isDay('23/12/2026')).toBe(false);
  });

  it('ammanDay uses Amman, not the server clock', () => {
    // 22:30 UTC on the 22nd is already the 23rd in Amman (UTC+3).
    expect(ammanDay(new Date('2026-12-22T22:30:00Z'))).toBe('2026-12-23');
  });
});

describe('timingProblem', () => {
  it('accepts a good timing', () => {
    expect(timingProblem({ schedule: 'WEEKDAYS', startDate: '2026-12-23', weekdays: [1] })).toBeNull();
  });
  it('needs weekdays for WEEKDAYS', () => {
    expect(timingProblem({ schedule: 'WEEKDAYS', startDate: '2026-12-23', weekdays: [] })).toMatch(/weekday/);
  });
  it('rejects an end before the start', () => {
    expect(
      timingProblem({ schedule: 'DAILY', startDate: '2026-12-23', endDate: '2026-12-01' }),
    ).toMatch(/before/);
  });
});

describe('resolveTargets', () => {
  it('an unscoped user picking all salesmen keeps the flag', () => {
    expect(resolveTargets({ allReps: true, repIds: [], visibleRepIds: null })).toEqual({ allReps: true, repIds: [] });
  });
  it("a supervisor's all means all of HIS salesmen", () => {
    expect(resolveTargets({ allReps: true, repIds: [], visibleRepIds: ['a', 'b'] })).toEqual({
      allReps: false,
      repIds: ['a', 'b'],
    });
  });
  it('a supervisor cannot pick a salesman outside his scope', () => {
    expect(resolveTargets({ allReps: false, repIds: ['a', 'x'], visibleRepIds: ['a', 'b'] })).toHaveProperty('problem');
  });
  it('someone must be picked', () => {
    expect(resolveTargets({ allReps: false, repIds: [], visibleRepIds: null })).toHaveProperty('problem');
  });
});

describe('visibleTo / editableBy', () => {
  const mixed = { allReps: false, repIds: ['a', 'x'] };
  it('a supervisor sees a task with one of his salesmen but cannot change it', () => {
    expect(visibleTo(mixed, ['a'])).toBe(true);
    expect(editableBy(mixed, ['a'])).toBe(false);
  });
  it('an all-salesmen task is read-only for a supervisor', () => {
    expect(visibleTo({ allReps: true, repIds: [] }, ['a'])).toBe(true);
    expect(editableBy({ allReps: true, repIds: [] }, ['a'])).toBe(false);
  });
  it('the unscoped office changes anything', () => {
    expect(editableBy(mixed, null)).toBe(true);
  });
});

describe('taskWhenAr', () => {
  it('says when, in Arabic', () => {
    expect(taskWhenAr({ schedule: 'DAILY', startDate: '2026-12-23' })).toBe('كل يوم');
    expect(taskWhenAr({ schedule: 'WEEKDAYS', startDate: '2026-12-23', weekdays: [0, 3] })).toBe('كل الأحد والأربعاء');
    expect(taskWhenAr({ schedule: 'ONCE', startDate: '2099-01-05' })).toBe('ليوم 05/01');
  });
});
