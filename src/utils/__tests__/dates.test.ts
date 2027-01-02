import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { resolveMonth, resolveDate, getMonthRange, daysInMonth } from '../dates.js';

describe('resolveMonth', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 2, 15)); // March 15, 2026
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns current month when no input', () => {
    expect(resolveMonth()).toBe('2026-03');
  });

  it('passes through YYYY-MM format', () => {
    expect(resolveMonth('2025-12')).toBe('2025-12');
  });

  /**
   * A date is not a month, and nothing said so (#117).
   *
   * `resolveMonth` returning `YYYY-MM-DD` unchanged is silent: the engine's
   * `dbMonth` is a `parseInt`, so a malformed month is written against and
   * reported as success while every reader keeps looking at the twelve months
   * that exist. Nine tools resolve a month through here and only one of them
   * re-checks the result, and the test that covered it asserted the wording
   * of that one tool's own message: loosening this regex to accept a day
   * still failed it, for the wrong reason, through the wrong guard.
   */
  it.each(['2026-09-15', '2026-09-1', '2026-09-15T00:00:00Z', '2026-09-'])(
    'refuses %s, which is a date and not a month',
    (input) => {
      expect(() => resolveMonth(input)).toThrow(/Could not parse month/);
    },
  );

  it('handles "this month" (EN)', () => {
    expect(resolveMonth('this month')).toBe('2026-03');
  });

  it('handles "este mes" (ES)', () => {
    expect(resolveMonth('este mes')).toBe('2026-03');
  });

  it('handles "last month" (EN)', () => {
    expect(resolveMonth('last month')).toBe('2026-02');
  });

  it('handles "mes pasado" (ES)', () => {
    expect(resolveMonth('mes pasado')).toBe('2026-02');
  });

  it('handles "next month" (EN)', () => {
    expect(resolveMonth('next month')).toBe('2026-04');
  });

  it('handles "próximo mes" (ES)', () => {
    expect(resolveMonth('próximo mes')).toBe('2026-04');
  });

  it('handles "N months ago" (EN)', () => {
    expect(resolveMonth('3 months ago')).toBe('2025-12');
  });

  it('handles "hace N meses" (ES)', () => {
    expect(resolveMonth('hace 3 meses')).toBe('2025-12');
  });

  it('handles "Month Year" (EN)', () => {
    expect(resolveMonth('January 2025')).toBe('2025-01');
  });

  it('handles "Month Year" (ES)', () => {
    expect(resolveMonth('enero 2025')).toBe('2025-01');
  });

  it('handles month name alone (assumes current year)', () => {
    expect(resolveMonth('december')).toBe('2026-12');
  });

  it('handles month abbreviation (ES)', () => {
    expect(resolveMonth('dic')).toBe('2026-12');
  });

  it('is case-insensitive', () => {
    expect(resolveMonth('THIS MONTH')).toBe('2026-03');
  });

  it('throws on invalid input', () => {
    expect(() => resolveMonth('garbage')).toThrow('Could not parse month');
  });

  it.each(['2026-13', '2026-00', '2026-99'])('refuses %s, which is not a month', (input) => {
    // `\d{2}` accepted these and returned them unchanged. Nothing downstream
    // catches it: the engine's `dbMonth` is a `parseInt`, so budget written for
    // "2026-13" lands on month 202613 and every reader keeps looking at the
    // twelve that exist. Measured against the engine: money moved to "2026-13"
    // left the source alone, never arrived anywhere, and raised no error.
    expect(() => resolveMonth(input)).toThrow('Could not parse month');
  });

  it('still accepts the edges of the real range', () => {
    expect(resolveMonth('2026-01')).toBe('2026-01');
    expect(resolveMonth('2026-12')).toBe('2026-12');
  });
});

describe('resolveDate', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 2, 15)); // March 15, 2026
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns today when no input', () => {
    expect(resolveDate()).toBe('2026-03-15');
  });

  it('passes through YYYY-MM-DD format', () => {
    expect(resolveDate('2025-12-25')).toBe('2025-12-25');
  });

  it('handles "today" (EN)', () => {
    expect(resolveDate('today')).toBe('2026-03-15');
  });

  it('handles "hoy" (ES)', () => {
    expect(resolveDate('hoy')).toBe('2026-03-15');
  });

  it('handles "yesterday" (EN)', () => {
    expect(resolveDate('yesterday')).toBe('2026-03-14');
  });

  it('handles "ayer" (ES)', () => {
    expect(resolveDate('ayer')).toBe('2026-03-14');
  });

  it('handles "N days ago" (EN)', () => {
    expect(resolveDate('5 days ago')).toBe('2026-03-10');
  });

  it('handles "hace N días" (ES)', () => {
    expect(resolveDate('hace 5 días')).toBe('2026-03-10');
  });

  it('handles "start of month" (EN)', () => {
    expect(resolveDate('start of month')).toBe('2026-03-01');
  });

  it('handles "inicio del mes" (ES)', () => {
    expect(resolveDate('inicio del mes')).toBe('2026-03-01');
  });

  it('handles "end of month" (EN)', () => {
    expect(resolveDate('end of month')).toBe('2026-03-31');
  });

  it('handles "fin del mes" (ES)', () => {
    expect(resolveDate('fin del mes')).toBe('2026-03-31');
  });

  it('throws on invalid input', () => {
    expect(() => resolveDate('garbage')).toThrow('Could not parse date');
  });
});

describe('days that do not exist', () => {
  // Actual turns the text into a number without checking it, so each of these
  // was saved as it is.
  it.each(['2026-02-31', '2026-02-29', '2026-13-01', '2026-00-10', '2026-06-00', '2026-06-31', '0000-01-01'])(
    'refuses %s',
    (day) => {
      expect(() => resolveDate(day)).toThrow(`"${day}" is not a day that exists`);
    },
  );

  it.each(['2028-02-29', '2026-12-31', '1900-01-01', '9999-12-31'])('takes %s', (day) => {
    expect(resolveDate(` ${day} `)).toBe(day);
  });
});

describe('"hace N meses"', () => {
  it('takes one month as well as several', () => {
    expect(resolveMonth('hace 1 mes')).toBe(resolveMonth('1 month ago'));
    expect(resolveMonth('hace 3 meses')).toBe(resolveMonth('3 months ago'));
    expect(() => resolveMonth('hace 1 mese')).toThrow(/Could not parse/);
  });
});

describe('getMonthRange', () => {
  it('returns correct range going back', () => {
    expect(getMonthRange('2026-03', 3)).toEqual(['2026-03', '2026-02', '2026-01']);
  });

  it('handles year boundary', () => {
    expect(getMonthRange('2026-02', 4)).toEqual(['2026-02', '2026-01', '2025-12', '2025-11']);
  });

  it('returns single month', () => {
    expect(getMonthRange('2026-03', 1)).toEqual(['2026-03']);
  });
});

describe('daysInMonth', () => {
  it('returns 31 for January', () => {
    expect(daysInMonth('2026-01')).toBe(31);
  });

  it('returns 28 for non-leap February', () => {
    expect(daysInMonth('2026-02')).toBe(28);
  });

  it('returns 29 for leap February', () => {
    expect(daysInMonth('2028-02')).toBe(29);
  });

  it('returns 30 for April', () => {
    expect(daysInMonth('2026-04')).toBe(30);
  });
});
