import { hostname, tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { cpuUsagePercent, diskUsagePercent, memoryUsagePercent } from './usage.js';

describe('cpuUsagePercent', () => {
  it('reports the busy share of the elapsed ticks', () => {
    const previous = { count: 4, total: 1000, idle: 800 };
    const current = { count: 4, total: 2000, idle: 1500 };
    // 1000 ticks elapsed, 700 of them idle.
    expect(cpuUsagePercent(previous, current)).toBe(30);
  });

  it('returns null when no time has passed', () => {
    const same = { count: 4, total: 1000, idle: 800 };
    expect(cpuUsagePercent(same, same)).toBeNull();
  });

  it('returns null when the counters went backwards, as after a reboot', () => {
    expect(
      cpuUsagePercent({ count: 4, total: 5000, idle: 4000 }, { count: 4, total: 100, idle: 80 }),
    ).toBeNull();
  });

  it('returns null when idle grew more than total, which cannot happen on one machine', () => {
    expect(
      cpuUsagePercent({ count: 4, total: 1000, idle: 800 }, { count: 4, total: 1100, idle: 1000 }),
    ).toBeNull();
  });

  it('reports a fully busy CPU as 100', () => {
    expect(
      cpuUsagePercent({ count: 1, total: 1000, idle: 500 }, { count: 1, total: 2000, idle: 500 }),
    ).toBe(100);
  });
});

describe('memoryUsagePercent', () => {
  const base = { freeBytes: 0, swapTotalBytes: 0, swapFreeBytes: 0 };

  it('counts the page cache as available, not used', () => {
    expect(memoryUsagePercent({ ...base, totalBytes: 1000, availableBytes: 750 })).toBe(25);
  });

  it('returns null for a total of zero', () => {
    expect(memoryUsagePercent({ ...base, totalBytes: 0, availableBytes: 0 })).toBeNull();
  });
});

describe('diskUsagePercent', () => {
  const base = { path: '/', device: '/dev/sda1', fstype: 'ext4' };

  it('divides by used + available, the way df does', () => {
    // 95 GB used, 0 GB available, 5 GB reserved for root: df says 100%, not 95%.
    expect(
      diskUsagePercent({ ...base, totalBytes: 100, usedBytes: 95, availableBytes: 0 }),
    ).toBe(100);
  });

  it('matches df on a filesystem with room left', () => {
    expect(diskUsagePercent({ ...base, totalBytes: 100, usedBytes: 40, availableBytes: 55 })).toBe(
      42.1,
    );
  });

  it('returns null for an empty filesystem', () => {
    expect(diskUsagePercent({ ...base, totalBytes: 0, usedBytes: 0, availableBytes: 0 })).toBeNull();
  });
});

describe('readHost hostname', () => {
  it('reports the host name when not containerised', async () => {
    const { readHost } = await import('./read.js');
    const reading = await readHost({ hostRoot: '' });
    expect(reading.hostname).toBe(hostname());
  });

  it('reports nothing rather than the container id when the host name is unknowable', async () => {
    const { readHost } = await import('./read.js');
    // A hostRoot that exists but holds no /etc/hostname — the shape of a host whose name lives
    // only in systemd. Falling back to os.hostname() here would print the container id.
    const reading = await readHost({ hostRoot: tmpdir() });
    expect(reading.hostname).toBe('');
  });
});
