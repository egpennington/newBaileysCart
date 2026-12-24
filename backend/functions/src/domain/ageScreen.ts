/**
 * WP-A family participation Slice 1 (spec r3 §3.5, CM-FAM-01): the neutral age screen, decided by the
 * server only.
 *
 * - Input is the full date of birth (YYYY-MM-DD). A birth year alone is ambiguous.
 * - The age is judged at the server's current date in UTC-12, the earliest calendar date anywhere, so no
 *   time zone can classify a 17-year-old as an adult.
 * - Adult: the 18th birthday falls on or before that date. A 29 February birthday counts as 1 March in
 *   non-leap years.
 * - Dates in the future (at UTC+14, the latest calendar date anywhere) or more than 120 years ago are
 *   INVALID.
 *
 * The date of birth is used only inside the request: it is never stored, logged or returned. Callers
 * keep only the verdict (account.register writes `ageBand: ADULT` and `attestedAt`).
 */

export const ADULT_AGE_YEARS = 18;
export const MAX_PLAUSIBLE_AGE_YEARS = 120;
const HOUR = 3_600_000;

export interface CalendarDate {
  readonly year: number;
  readonly month: number; // 1-12
  readonly day: number; // 1-31
}

const DOB = /^(\d{4})-(\d{2})-(\d{2})$/;

function isLeap(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysIn(year: number, month: number): number {
  return [31, isLeap(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] ?? 0;
}

/** A real calendar date in YYYY-MM-DD form, else null. */
export function parseCalendarDate(value: unknown): CalendarDate | null {
  if (typeof value !== "string") return null;
  const m = DOB.exec(value);
  if (m === null) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > daysIn(year, month)) return null;
  return { year, month, day };
}

/** The calendar date at `nowMillis` shifted by `offsetHours` from UTC. */
export function calendarDateAt(nowMillis: number, offsetHours: number): CalendarDate {
  const d = new Date(nowMillis + offsetHours * HOUR);
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

function compare(a: CalendarDate, b: CalendarDate): number {
  return a.year - b.year || a.month - b.month || a.day - b.day;
}

/** The date `years` after `dob`; 29 February becomes 1 March when the target year is not a leap year. */
export function anniversary(dob: CalendarDate, years: number): CalendarDate {
  const year = dob.year + years;
  if (dob.month === 2 && dob.day === 29 && !isLeap(year)) return { year, month: 3, day: 1 };
  return { year, month: dob.month, day: dob.day };
}

export type AgeVerdict = "ADULT" | "UNDER_18" | "INVALID";

export function ageVerdict(dateOfBirth: unknown, nowMillis: number): AgeVerdict {
  const dob = parseCalendarDate(dateOfBirth);
  if (dob === null) return "INVALID";
  if (compare(dob, calendarDateAt(nowMillis, +14)) > 0) return "INVALID"; // in the future everywhere
  const earliest = calendarDateAt(nowMillis, -12);
  if (compare(anniversary(dob, MAX_PLAUSIBLE_AGE_YEARS), earliest) < 0) return "INVALID";
  return compare(anniversary(dob, ADULT_AGE_YEARS), earliest) <= 0 ? "ADULT" : "UNDER_18";
}
