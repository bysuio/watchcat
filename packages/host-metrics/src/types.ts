/**
 * Cumulative CPU time counters, straight from the kernel.
 *
 * These are raw tick counts, not seconds, and they are deliberately left that way: a usage
 * percentage is a ratio of two differences, so the unit cancels. Converting to seconds would
 * mean guessing `USER_HZ`, which is a compile-time constant of the *host* kernel that a
 * process in a container cannot read.
 */
export interface CpuCounters {
  /** Number of logical CPUs, counted from the per-core lines. */
  count: number;
  /** user + nice + system + idle + iowait + irq + softirq + steal. */
  total: number;
  /** idle + iowait. Time the CPU had nothing runnable. */
  idle: number;
}

export interface MemoryReading {
  totalBytes: number;
  /**
   * What a new allocation could actually get, per the kernel's own estimate (`MemAvailable`).
   * This is the number to alert on: `MemFree` looks alarmingly low on every healthy Linux box
   * because the page cache is doing its job.
   */
  availableBytes: number;
  freeBytes: number;
  swapTotalBytes: number;
  swapFreeBytes: number;
}

export interface DiskReading {
  /** Mount point as the host sees it, e.g. `/` or `/var/lib/docker`. */
  path: string;
  device: string;
  fstype: string;
  totalBytes: number;
  /** Blocks in use, including the root-only reserve — this is what `df` counts as Used. */
  usedBytes: number;
  /** What an unprivileged process can still write. `df` calls this Avail. */
  availableBytes: number;
}

export interface DiskError {
  path: string;
  error: string;
}

export interface HostReading {
  hostname: string;
  uptimeSeconds: number;
  /** 1, 5 and 15 minute load averages. */
  loadavg: [number, number, number];
  /** null when the platform exposes no usable CPU counters. */
  cpu: CpuCounters | null;
  /** null when the platform exposes no usable memory figures. */
  memory: MemoryReading | null;
  disks: DiskReading[];
  /** Mount points that could not be measured, kept so the dashboard can say why. */
  diskErrors: DiskError[];
}
