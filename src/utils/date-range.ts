import { resolveDate } from './dates.js';

/**
 * The start of a range nobody gave a start for: the first of this month, or of
 * the month of the end date when that is an earlier one.
 *
 * With the first of this month alone, `end_date: "2026-11-30"` asked in January
 * searched from January back to November and answered that there was nothing.
 */
export function defaultStart(endDate: string): string {
  const thisMonth = resolveDate('start of month');
  const thatMonth = `${endDate.slice(0, 7)}-01`;
  return thatMonth < thisMonth ? thatMonth : thisMonth;
}

/** A range the wrong way round finds nothing, which reads as an answer. */
export function requireOrder(startDate: string, endDate: string): void {
  if (startDate > endDate) {
    throw new Error(`start_date ${startDate} is after end_date ${endDate}, so no date is in between.`);
  }
}

/** `slice` takes 0, -1 and 2.5 without a word, and answers about other rows. */
export function requireLimit(limit: number): void {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error(`limit must be a whole number of at least 1. Got ${limit}.`);
  }
}
