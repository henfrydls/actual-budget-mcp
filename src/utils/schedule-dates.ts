import * as api from '@actual-app/api';
import { formatDate, resolveDate } from './dates.js';

export const FREQUENCIES = ['once', 'daily', 'weekly', 'monthly', 'yearly'] as const;
export type Frequency = (typeof FREQUENCIES)[number];

/** A recurrence as the engine stores it. */
export interface Recurrence {
  start: string;
  frequency: string;
  interval?: number;
  patterns?: Array<{ type: string; value: number }>;
  skipWeekend?: boolean;
  weekendSolveMode?: string;
  endMode?: string;
  endDate?: string;
  endOccurrences?: number;
}

/** The date of a schedule: a day when it happens once. */
export type When = string | Recurrence;

export interface WhenInput {
  date?: string;
  frequency?: Frequency;
  interval?: number;
  end_date?: string;
  weekend?: 'keep' | 'before' | 'after';
}

const NOTHING = 'Nothing was saved.';

export function isRecurrence(value: unknown): value is Recurrence {
  return typeof value === 'object' && value !== null && 'frequency' in value;
}

/** A day that exists: the engine takes 2027-02-31 and moves it. */
function realDay(input: string, field: string): string {
  const day = resolveDate(input);
  const [year, month, date] = day.split('-').map(Number);
  if (formatDate(new Date(year, month - 1, date)) !== day) {
    throw new Error(`${field} "${input}" is not a day that exists. ${NOTHING}`);
  }
  return day;
}

function addDays(day: string, days: number): string {
  const [year, month, date] = day.split('-').map(Number);
  return formatDate(new Date(year, month - 1, date + days));
}

const weekday = (day: string) => new Date(`${day}T00:00:00`).getDay();

/** The next days it falls on, from `start` on, the way the app shows them. */
export async function upcoming(when: When, start: string, count: number): Promise<string[]> {
  return (await api.getScheduleDates(when as never, { start, count })) as string[];
}

/**
 * The next date Actual saves when it works it out again, or undefined when no
 * date is left.
 *
 * It is the first upcoming day with one exception, measured: on a weekend, a
 * schedule moved to the Friday before is saved with the Friday that has just
 * passed.
 */
export async function nextDateFrom(when: When, today: string): Promise<string | undefined> {
  if (isRecurrence(when) && when.skipWeekend && when.weekendSolveMode === 'before') {
    const [day] = await upcoming({ ...when, skipWeekend: false }, today, 1);
    const past = day === undefined ? 0 : weekday(day) === 6 ? 1 : weekday(day) === 0 ? 2 : 0;
    if (past > 0 && addDays(day, -past) < today) return addDays(day, -past);
  }
  return (await upcoming(when, today, 1))[0];
}

/** The day a recurrence is waiting on, before a weekend moves it. */
async function unmovedNext(old: Recurrence, next: string): Promise<string> {
  if (!old.skipWeekend) return next;
  const from = old.weekendSolveMode === 'after' && weekday(next) === 1 ? addDays(next, -2) : next;
  return (await upcoming({ ...old, skipWeekend: false }, from, 1))[0] ?? next;
}

/** What tells two dates apart, without the leftovers the app keeps beside them. */
function essence(when: When | null | undefined): string {
  if (!isRecurrence(when)) return JSON.stringify(when ?? null);
  return JSON.stringify([
    when.start,
    when.frequency,
    when.interval || 1,
    // Only a monthly one uses them.
    when.frequency === 'monthly' ? (when.patterns ?? []).map((p) => [p.type, p.value]) : [],
    when.skipWeekend ? when.weekendSolveMode : null,
    when.endMode === 'on_date' ? when.endDate : null,
    when.endMode === 'after_n_occurrences' ? when.endOccurrences : null,
  ]);
}

export const sameWhen = (a: When | null | undefined, b: When | null | undefined) =>
  essence(a) === essence(b);

/** A monthly on several days, or on a weekday such as the last Friday. */
function hasOwnDays(old: Recurrence): boolean {
  const patterns = old.frequency === 'monthly' ? (old.patterns ?? []) : [];
  return patterns.length > 1 || patterns.some((p) => p.type !== 'day');
}

/**
 * What to know about a day that some months or years do not have.
 *
 * Measured: from Actual 27.1 the last day of the month stands in for it.
 * 26.12 skipped those months and years, and its apps still do.
 */
export function dayNotes(when: When): string[] {
  if (!isRecurrence(when)) return [];
  const day = Number(when.start.slice(8));
  const patterns = when.patterns ?? [];
  const older = 'Actual apps older than 27.1 skip';
  if (when.frequency === 'monthly') {
    const [only] = patterns;
    const on = patterns.length === 0 ? day : patterns.length === 1 && only.type === 'day' ? only.value : 0;
    if (on > 28) {
      return [`In months that have no day ${on} it falls on the last day. ${older} those months.`];
    }
    if (day === 31 && patterns.length === 1 && patterns[0].value === -1) {
      return ['It is set for the last day of the month, because some months have no day 31.'];
    }
  }
  if (when.frequency === 'yearly' && when.start.slice(5) === '02-29') {
    return [`In years that are not leap years it falls on 28 February. ${older} those years.`];
  }
  return [];
}

/**
 * The date a schedule would have, from what it has now and what was asked for.
 *
 * Changing the day, the frequency or the interval writes the recurrence again.
 * Changing only the end or the weekends keeps the rest as it is stored, which
 * may be something that cannot be written here, such as the last Friday.
 */
export async function buildWhen(
  stored: When | null,
  next: string | null,
  input: WhenInput,
  today: string,
): Promise<When> {
  const { interval, weekend } = input;
  const old = isRecurrence(stored) ? stored : null;
  const target = input.frequency ?? old?.frequency ?? 'once';
  const date = input.date === undefined ? undefined : realDay(input.date, 'date');

  if (target === 'once') {
    if (interval !== undefined || weekend !== undefined || input.end_date !== undefined) {
      throw new Error(
        'interval, end_date and weekend only go with a schedule that repeats. Pass frequency ' +
          `as well. ${NOTHING}`,
      );
    }
    if (date === undefined && typeof stored === 'string') return stored;
    const day = date ?? next;
    if (!day || day < today) {
      throw new Error(
        `${day ? `${day} has already passed` : 'It has no date'}, and this happens once. Pass a ` +
          `date from today on. ${NOTHING}`,
      );
    }
    return day;
  }

  if (interval !== undefined && !(Number.isInteger(interval) && interval >= 1)) {
    throw new Error(`interval has to be a whole number from 1 up. ${NOTHING}`);
  }

  let when: Recurrence;
  const rewritten =
    old === null ||
    date !== undefined ||
    target !== old.frequency ||
    (interval !== undefined && interval !== (old.interval || 1));
  if (!rewritten) {
    when = { ...old };
  } else {
    if (old && hasOwnDays(old) && (date === undefined || input.frequency === undefined)) {
      throw new Error(
        'This schedule falls on several days of the month or on a weekday of it, and this tool ' +
          'cannot write that. To replace it with a simpler one, pass both date and frequency. ' +
          `Otherwise change it in Actual. ${NOTHING}`,
      );
    }
    if (old?.endMode === 'after_n_occurrences' && input.end_date === undefined) {
      throw new Error(
        `This schedule ends after ${old.endOccurrences} times, and the count would start again. ` +
          `Pass end_date as well, with a day or "never". ${NOTHING}`,
      );
    }
    const start =
      date ?? (old && next ? await unmovedNext(old, next) : typeof stored === 'string' ? stored : next);
    if (!start) throw new Error(`It has no date. Pass date as well. ${NOTHING}`);
    const oldDay = Number(old?.start.slice(8));
    if (
      date === undefined &&
      target === 'yearly' &&
      old?.frequency === 'yearly' &&
      old.start.endsWith('-02-29') &&
      !start.endsWith('-02-29')
    ) {
      throw new Error(
        `This schedule is on 29 February and is waiting on ${start}. Pass date as well, to say ` +
          `which day it is on from now on. ${NOTHING}`,
      );
    }
    const sameDays = date === undefined && old?.frequency === 'monthly' && target === 'monthly';
    when = {
      start,
      frequency: target,
      interval: interval ?? (old?.frequency === target ? old.interval || 1 : 1),
      // -1 is the last day of each month. A monthly from the 31st means the
      // same from Actual 27.1, and before it skipped the months without one.
      // One on the 30th can be waiting on 28 February, so its own day is
      // written down when the start moves there.
      patterns: sameDays
        ? old.patterns?.length || oldDay <= 28
          ? (old.patterns ?? [])
          : [{ type: 'day', value: oldDay === 31 ? -1 : oldDay }]
        : target === 'monthly' && start.endsWith('-31')
          ? [{ type: 'day', value: -1 }]
          : [],
      skipWeekend: old?.skipWeekend ?? false,
      weekendSolveMode: old?.weekendSolveMode ?? 'after',
      endMode: old?.endMode ?? 'never',
      ...(old?.endDate ? { endDate: old.endDate } : {}),
    };
  }

  if (input.end_date !== undefined) {
    if (input.end_date.trim().toLowerCase() === 'never') when.endMode = 'never';
    else {
      when.endMode = 'on_date';
      when.endDate = realDay(input.end_date, 'end_date');
    }
  }
  if (weekend !== undefined) {
    when.skipWeekend = weekend !== 'keep';
    if (weekend !== 'keep') when.weekendSolveMode = weekend;
  }
  return when;
}
