import { BadRequestException } from '@nestjs/common';

/** An explicit, inclusive window asked for by `?from=&to=`. */
export interface TimeRange {
  from: Date;
  to: Date;
}

/**
 * The longest window a single query may ask for.
 *
 * It matches HISTORY_RETENTION_DAYS, so the cap can never be the reason a stored row is
 * unreachable — anything older than this has already been pruned.
 */
export const MAX_RANGE_DAYS = 92;

const DAY_MS = 86_400_000;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * A bare `YYYY-MM-DD` is read as a **UTC** day: `from` opens it, `to` closes it, so
 * `from=2026-09-01&to=2026-09-01` is one whole day and not an empty instant.
 *
 * The dashboard never relies on that, because a day means the viewer's day and the server
 * has no way to know their zone: it converts its own midnights and sends full instants.
 * Date-only exists for the person typing a curl by hand.
 */
function parseBound(value: string, name: 'from' | 'to'): Date {
  const text = DATE_ONLY.test(value)
    ? `${value}T${name === 'from' ? '00:00:00.000' : '23:59:59.999'}Z`
    : value;
  const at = new Date(text);
  if (Number.isNaN(at.getTime())) {
    throw new BadRequestException(`\`${name}\` is not a date: ${value}`);
  }
  return at;
}

/**
 * Reads `?from=&to=` into a range, or null when neither was given and the caller should fall
 * back to its own relative window.
 *
 * One bound without the other is refused rather than guessed: "from 1 September" and "up to
 * 1 September" are different questions, and picking one silently would answer the wrong one.
 */
export function parseTimeRange(from?: string, to?: string): TimeRange | null {
  if (!from && !to) return null;
  if (!from || !to) {
    throw new BadRequestException('`from` and `to` must be given together.');
  }

  const start = parseBound(from, 'from');
  const end = parseBound(to, 'to');

  if (end.getTime() < start.getTime()) {
    throw new BadRequestException('`from` must not be later than `to`.');
  }
  if (end.getTime() - start.getTime() > MAX_RANGE_DAYS * DAY_MS) {
    throw new BadRequestException(`A range may not span more than ${MAX_RANGE_DAYS} days.`);
  }

  return { from: start, to: end };
}

/** How many minutes the range covers, rounded up; never 0, so it can be divided by. */
export function spanMinutes(range: TimeRange): number {
  return Math.max(1, Math.ceil((range.to.getTime() - range.from.getTime()) / 60_000));
}

/** Minutes per point that keep a window inside `maxPoints`. */
export function stepMinutesFor(windowMinutes: number, maxPoints: number): number {
  return Math.max(1, Math.ceil(windowMinutes / maxPoints));
}
