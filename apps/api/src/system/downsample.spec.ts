import { describe, expect, it } from 'vitest';
import { downsampleMetrics, type MetricSample } from './downsample.js';

function sample(minute: number, host: string, cpu: number | null): MetricSample {
  return {
    id: minute,
    host,
    at: new Date(Date.UTC(2026, 8, 1, 0, minute)),
    cpuPercent: cpu,
    memoryPercent: cpu === null ? null : cpu / 2,
    diskPercent: 50,
    load1: 1,
  };
}

describe('downsampleMetrics', () => {
  it('returns the rows untouched when a point per minute already fits', () => {
    const rows = [sample(0, 'a', 10), sample(1, 'a', 20)];
    expect(downsampleMetrics(rows, 1)).toBe(rows);
  });

  it('keeps the peak of a bucket, not its average', () => {
    const rows = [sample(0, 'a', 5), sample(1, 'a', 95), sample(2, 'a', 5)];
    const [point] = downsampleMetrics(rows, 5);
    expect(point.cpuPercent).toBe(95);
    expect(point.memoryPercent).toBe(47.5);
  });

  it('never merges two hosts into one line', () => {
    const rows = [sample(0, 'a', 10), sample(1, 'b', 90)];
    const points = downsampleMetrics(rows, 60);
    expect(points).toHaveLength(2);
    expect(points.map((point) => point.cpuPercent).sort()).toEqual([10, 90]);
  });

  it('stamps each point at the start of its bucket', () => {
    const points = downsampleMetrics([sample(7, 'a', 10), sample(9, 'a', 20)], 5);
    expect(points).toHaveLength(1);
    expect(points[0].at.toISOString()).toBe('2026-09-01T00:05:00.000Z');
  });

  it('lets a real reading win over a host that could not be read', () => {
    const points = downsampleMetrics([sample(0, 'a', null), sample(1, 'a', 30)], 5);
    expect(points[0].cpuPercent).toBe(30);
  });

  it('reports no reading only when the whole bucket had none', () => {
    const points = downsampleMetrics([sample(0, 'a', null), sample(1, 'a', null)], 5);
    expect(points[0].cpuPercent).toBeNull();
  });

  it('returns points in time order', () => {
    const rows = [sample(30, 'a', 1), sample(0, 'a', 2), sample(15, 'a', 3)];
    const times = downsampleMetrics(rows, 5).map((point) => point.at.getTime());
    expect(times).toEqual([...times].sort((a, b) => a - b));
  });

  it('does not mutate the rows it was handed', () => {
    const rows = [sample(0, 'a', 5), sample(1, 'a', 95)];
    downsampleMetrics(rows, 5);
    expect(rows[0].cpuPercent).toBe(5);
    expect(rows[0].at.toISOString()).toBe('2026-09-01T00:00:00.000Z');
  });
});
