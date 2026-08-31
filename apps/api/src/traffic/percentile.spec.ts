import { describe, expect, it } from 'vitest';
import { percentile } from './percentile.js';

describe('percentile', () => {
  it('returns 0 for an empty sample rather than NaN', () => {
    expect(percentile([], 0.95)).toBe(0);
  });

  it('returns a value that actually occurred', () => {
    const samples = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(percentile(samples, 0.95)).toBe(95);
    expect(percentile(samples, 0.5)).toBe(50);
  });

  it('is unaffected by input order', () => {
    expect(percentile([9, 1, 5, 3, 7], 0.95)).toBe(9);
  });

  it('does not mutate the caller sample', () => {
    const samples = [3, 1, 2];
    percentile(samples, 0.95);
    expect(samples).toEqual([3, 1, 2]);
  });
});
