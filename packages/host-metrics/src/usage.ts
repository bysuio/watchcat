import type { CpuCounters, DiskReading, MemoryReading } from './types.js';

/**
 * CPU usage between two readings, as a percentage.
 *
 * Returns null when the pair cannot produce an honest number: no earlier reading yet (the first
 * poll after a restart), no time elapsed, or counters that went backwards — which happens when
 * the host reboots between polls, or when the two readings came from different machines.
 * Reporting 0% in those cases would look exactly like an idle server.
 */
export function cpuUsagePercent(previous: CpuCounters, current: CpuCounters): number | null {
  const totalDelta = current.total - previous.total;
  const idleDelta = current.idle - previous.idle;

  if (totalDelta <= 0 || idleDelta < 0 || idleDelta > totalDelta) return null;

  return clampPercent(((totalDelta - idleDelta) / totalDelta) * 100);
}

/** Memory in use as a percentage, counting the page cache as available rather than used. */
export function memoryUsagePercent(memory: MemoryReading): number | null {
  if (memory.totalBytes <= 0) return null;
  const used = memory.totalBytes - memory.availableBytes;
  return clampPercent((used / memory.totalBytes) * 100);
}

/**
 * Disk usage as a percentage, using `df`'s definition.
 *
 * The denominator is used + available, *not* the filesystem's total size. ext4 reserves ~5% of
 * the blocks for root, and those blocks are neither usable nor counted by `df`. Dividing by the
 * total instead would report ~95% on a genuinely full disk and never trip a 96% threshold.
 */
export function diskUsagePercent(disk: DiskReading): number | null {
  const denominator = disk.usedBytes + disk.availableBytes;
  if (denominator <= 0) return null;
  return clampPercent((disk.usedBytes / denominator) * 100);
}

/** Guards against a reading that would otherwise render as `-0.0%` or `100.0001%`. */
function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, Math.round(value * 10) / 10));
}
