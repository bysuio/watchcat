import { BadRequestException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { MAX_RANGE_DAYS, parseTimeRange, spanMinutes, stepMinutesFor } from './time-range.js';

describe('parseTimeRange', () => {
  it('returns null when neither bound is given, so callers keep their relative window', () => {
    expect(parseTimeRange(undefined, undefined)).toBeNull();
    expect(parseTimeRange('', '')).toBeNull();
  });

  it('reads a bare date as a whole UTC day', () => {
    const range = parseTimeRange('2026-09-01', '2026-09-01');
    expect(range?.from.toISOString()).toBe('2026-09-01T00:00:00.000Z');
    expect(range?.to.toISOString()).toBe('2026-09-01T23:59:59.999Z');
  });

  it('spans the last day of a multi-day range in full', () => {
    const range = parseTimeRange('2026-09-01', '2026-09-03');
    expect(range?.to.toISOString()).toBe('2026-09-03T23:59:59.999Z');
  });

  it('takes a full instant as given, so a browser can send its own midnight', () => {
    const range = parseTimeRange('2026-08-31T15:00:00.000Z', '2026-09-09T14:59:59.999Z');
    expect(range?.from.toISOString()).toBe('2026-08-31T15:00:00.000Z');
    expect(range?.to.toISOString()).toBe('2026-09-09T14:59:59.999Z');
  });

  it('refuses one bound without the other rather than guessing the other end', () => {
    expect(() => parseTimeRange('2026-09-01', undefined)).toThrow(BadRequestException);
    expect(() => parseTimeRange(undefined, '2026-09-01')).toThrow(BadRequestException);
  });

  it('refuses a date it cannot parse', () => {
    expect(() => parseTimeRange('yesterday', '2026-09-01')).toThrow(BadRequestException);
    expect(() => parseTimeRange('2026-09-01', '2026-13-40')).toThrow(BadRequestException);
  });

  it('refuses a reversed range', () => {
    expect(() => parseTimeRange('2026-09-09', '2026-09-01')).toThrow(BadRequestException);
  });

  it('accepts a range exactly at the cap and refuses one past it', () => {
    const from = new Date('2026-01-01T00:00:00.000Z');
    const at = (days: number) => new Date(from.getTime() + days * 86_400_000).toISOString();

    expect(parseTimeRange(from.toISOString(), at(MAX_RANGE_DAYS))).not.toBeNull();
    expect(() => parseTimeRange(from.toISOString(), at(MAX_RANGE_DAYS + 1))).toThrow(
      BadRequestException,
    );
  });
});

describe('spanMinutes', () => {
  it('measures the window in minutes, rounding up', () => {
    const range = parseTimeRange('2026-09-01T00:00:00.000Z', '2026-09-01T01:30:30.000Z');
    expect(range && spanMinutes(range)).toBe(91);
  });

  it('never returns 0, so it can be divided by', () => {
    const at = '2026-09-01T00:00:00.000Z';
    const range = parseTimeRange(at, at);
    expect(range && spanMinutes(range)).toBe(1);
  });
});

describe('stepMinutesFor', () => {
  it('leaves a window that already fits at one point per minute', () => {
    expect(stepMinutesFor(60, 180)).toBe(1);
    expect(stepMinutesFor(180, 180)).toBe(1);
  });

  it('grows the step just enough to stay inside the budget', () => {
    expect(stepMinutesFor(1440, 180)).toBe(8);
    expect(Math.ceil(1440 / stepMinutesFor(1440, 180))).toBeLessThanOrEqual(180);
    expect(Math.ceil(132_480 / stepMinutesFor(132_480, 180))).toBeLessThanOrEqual(180);
  });
});
