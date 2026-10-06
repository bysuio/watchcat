/**
 * The dashboard's date-range selection.
 *
 * A range is two *local* calendar days, inclusive at both ends, because that is what a person
 * picking "September 1st" means. The API is never told a bare date: this module converts the
 * viewer's own midnights into instants, so a range means the same window whatever zone the
 * server keeps its clock in.
 */
export interface DateRange {
  /** `YYYY-MM-DD` in the viewer's local zone. */
  from: string;
  to: string;
}

/** Mirrors MAX_RANGE_DAYS in apps/api/src/common/time-range.ts, which refuses anything longer. */
export const MAX_RANGE_DAYS = 92;

const DAY_MS = 86_400_000;
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export function isDay(value: string | null | undefined): value is string {
  if (!value || !DAY_PATTERN.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(year, month - 1, day);
  // Rejects 2026-02-31, which Date would roll forward into March.
  return date.getMonth() === month - 1 && date.getDate() === day;
}

/** A Date as the local calendar day it falls on. `toISOString().slice(0, 10)` would be UTC's. */
export function toDay(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

export function today(): string {
  return toDay(new Date());
}

export function shiftDays(day: string, days: number): string {
  const [year, month, date] = day.split('-').map(Number);
  return toDay(new Date(year, month - 1, date + days));
}

/** Whole days covered, both ends counted: a single day is 1. */
export function dayCount(range: DateRange): number {
  const [fromYear, fromMonth, fromDate] = range.from.split('-').map(Number);
  const [toYear, toMonth, toDate] = range.to.split('-').map(Number);
  const span =
    new Date(toYear, toMonth - 1, toDate).getTime() -
    new Date(fromYear, fromMonth - 1, fromDate).getTime();
  return Math.round(span / DAY_MS) + 1;
}

/**
 * Puts a range the user typed into a shape the API will accept: ends in order, and no longer
 * than the cap. Picking a `from` after the current `to` reads as "start here", so the range
 * swaps rather than erroring.
 */
export function normalizeRange(range: DateRange): DateRange {
  const ordered = range.from <= range.to ? range : { from: range.to, to: range.from };
  if (dayCount(ordered) <= MAX_RANGE_DAYS) return ordered;
  return { from: shiftDays(ordered.to, -(MAX_RANGE_DAYS - 1)), to: ordered.to };
}

/** The last `days` days, ending today. */
export function lastDays(days: number): DateRange {
  return { from: shiftDays(today(), -(days - 1)), to: today() };
}

export function readRange(from: string | null, to: string | null): DateRange | null {
  if (!isDay(from) || !isDay(to)) return null;
  return normalizeRange({ from, to });
}

function startOfDay(day: string): Date {
  const [year, month, date] = day.split('-').map(Number);
  return new Date(year, month - 1, date, 0, 0, 0, 0);
}

function endOfDay(day: string): Date {
  const [year, month, date] = day.split('-').map(Number);
  return new Date(year, month - 1, date, 23, 59, 59, 999);
}

/** The `from=&to=` query string for a range, as the instants the viewer's own day starts and ends. */
export function rangeParams(range: DateRange): string {
  const from = encodeURIComponent(startOfDay(range.from).toISOString());
  const to = encodeURIComponent(endOfDay(range.to).toISOString());
  return `from=${from}&to=${to}`;
}

/**
 * The query string a history panel should use: an explicit range when one is chosen, and the
 * caller's own rolling window otherwise.
 */
export function historyQuery(range: DateRange | null, liveQuery: string): string {
  if (range) return `?${rangeParams(range)}`;
  return liveQuery ? `?${liveQuery}` : '';
}

const LABEL = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const LABEL_WITH_YEAR = new Intl.DateTimeFormat(undefined, {
  year: 'numeric',
  month: 'short',
  day: 'numeric',
});

/** `Sep 1 – Sep 9, 2026`, or one date when the range is a single day. */
export function formatRange(range: DateRange): string {
  const to = LABEL_WITH_YEAR.format(startOfDay(range.to));
  if (range.from === range.to) return to;
  return `${LABEL.format(startOfDay(range.from))} – ${to}`;
}

/** True once a range covers more than one day, which is when a clock alone stops locating a point. */
export function spansDays(range: DateRange | null): boolean {
  return range !== null && range.from !== range.to;
}
