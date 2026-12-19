'use client';

import { CalendarDays, ChevronLeft, ChevronRight, Radio } from 'lucide-react';
import { useId } from 'react';
import {
  type DateRange,
  dayCount,
  isDay,
  lastDays,
  MAX_RANGE_DAYS,
  normalizeRange,
  shiftDays,
  today,
} from '@/lib/range';
import { Button } from './ui/button';

const PRESETS: { label: string; days: number }[] = [
  { label: 'Today', days: 1 },
  { label: '7d', days: 7 },
  { label: '30d', days: 30 },
];

/**
 * Picks the window the history panels read.
 *
 * Native `<input type="date">` rather than a calendar library: it is keyboard-navigable and
 * localised for free, and a date picker is not worth a dependency in a tool whose selling
 * point is one `docker compose up`.
 */
export function RangePicker({
  range,
  onChange,
}: {
  range: DateRange | null;
  onChange: (next: DateRange | null) => void;
}) {
  const fromId = useId();
  const toId = useId();
  const max = today();

  function setBound(bound: 'from' | 'to', value: string) {
    if (!isDay(value)) return;
    const base = range ?? { from: value, to: value };
    onChange(normalizeRange({ ...base, [bound]: value }));
  }

  // Steps the whole window, keeping its length: the natural way to walk back week by week.
  // Stepping forward stops at today rather than opening a window over days that have not
  // happened, which would just look like an outage.
  function step(days: number) {
    if (!range) return;
    const length = dayCount(range);
    const shifted = shiftDays(range.to, days);
    // biome-ignore lint/complexity/useMathMinMax: these are YYYY-MM-DD strings; Math.min would return NaN.
    const to = shifted > max ? max : shifted;
    onChange(normalizeRange({ from: shiftDays(to, -(length - 1)), to }));
  }

  const days = range ? dayCount(range) : 0;
  const atToday = range?.to === max;

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <Button
        active={range === null}
        onClick={() => onChange(null)}
        title="Follow the present — the panels resume polling"
      >
        <Radio aria-hidden className="size-3.5" />
        Live
      </Button>

      {PRESETS.map((preset) => (
        <Button
          key={preset.label}
          active={range !== null && atToday && days === preset.days}
          onClick={() => onChange(lastDays(preset.days))}
        >
          {preset.label}
        </Button>
      ))}

      <span aria-hidden className="mx-0.5 h-4 w-px bg-hairline" />

      <CalendarDays aria-hidden className="size-3.5 text-ink-muted" />
      <label className="sr-only" htmlFor={fromId}>
        Range start
      </label>
      <input
        id={fromId}
        type="date"
        max={max}
        value={range?.from ?? ''}
        onChange={(event) => setBound('from', event.target.value)}
        className="h-7 rounded-md border border-hairline bg-transparent px-2 text-xs text-ink-2"
      />
      <span className="text-xs text-ink-muted">to</span>
      <label className="sr-only" htmlFor={toId}>
        Range end
      </label>
      <input
        id={toId}
        type="date"
        max={max}
        value={range?.to ?? ''}
        onChange={(event) => setBound('to', event.target.value)}
        className="h-7 rounded-md border border-hairline bg-transparent px-2 text-xs text-ink-2"
      />

      {range ? (
        <>
          <Button
            aria-label={`Back ${days} day(s)`}
            title={`Back ${days} day(s)`}
            onClick={() => step(-days)}
          >
            <ChevronLeft aria-hidden className="size-3.5" />
          </Button>
          <Button
            aria-label={`Forward ${days} day(s)`}
            title={atToday ? 'Already at today' : `Forward ${days} day(s)`}
            disabled={atToday}
            onClick={() => step(days)}
          >
            <ChevronRight aria-hidden className="size-3.5" />
          </Button>
          <span className="text-xs text-ink-muted">
            {days} day{days === 1 ? '' : 's'}
            {days === MAX_RANGE_DAYS ? ' (max)' : ''}
          </span>
        </>
      ) : null}
    </div>
  );
}
