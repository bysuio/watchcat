import { hostname as osHostname, cpus as osCpus, freemem, loadavg, totalmem, uptime } from 'node:os';
import { readFile, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { parseMemInfo, parseMounts, parseProcStat, type MountEntry } from './parse.js';
import type { CpuCounters, DiskError, DiskReading, HostReading, MemoryReading } from './types.js';

export interface ReadOptions {
  /**
   * Where the host's own filesystem tree is bind-mounted, when this process runs in a container.
   *
   * The convention `node_exporter` established: bind-mount `/` to `/host` and point here. It is
   * needed only for disks. `/proc/stat` and `/proc/meminfo` are not namespaced, so CPU and
   * memory report host figures with or without it; the mount table and `statfs()` are, and the
   * container's own `/` is the image's overlay, whose size says nothing about the disk that
   * actually fills up.
   *
   * Empty string means "this process can see the real root already", which is the case when
   * running outside a container.
   */
  hostRoot?: string;
  /** Used only when no mount table is readable (macOS during development). */
  fallbackPaths?: string[];
}

async function readTextOrNull(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
}

/**
 * CPU counters from `/proc/stat`, falling back to `os.cpus()`.
 *
 * The fallback exists so `pnpm dev` works on macOS. It is strictly worse on Linux — Node's
 * `os.cpus()` omits `iowait` and `steal`, and steal is exactly what tells you a cloud VM is
 * being throttled — so it is never preferred when `/proc/stat` is there.
 */
async function readCpu(): Promise<CpuCounters | null> {
  const text = await readTextOrNull('/proc/stat');
  const parsed = text === null ? null : parseProcStat(text);
  if (parsed) return parsed;

  const cores = osCpus();
  if (cores.length === 0) return null;

  let total = 0;
  let idle = 0;
  for (const core of cores) {
    const times = core.times;
    total += times.user + times.nice + times.sys + times.idle + times.irq;
    idle += times.idle;
  }
  return { count: cores.length, total, idle };
}

async function readMemory(): Promise<MemoryReading | null> {
  const text = await readTextOrNull('/proc/meminfo');
  const parsed = text === null ? null : parseMemInfo(text);
  if (parsed) return parsed;

  const totalBytes = totalmem();
  if (totalBytes <= 0) return null;
  // No page-cache figure available here, so free is the best estimate of available.
  const freeBytes = freemem();
  return {
    totalBytes,
    availableBytes: freeBytes,
    freeBytes,
    swapTotalBytes: 0,
    swapFreeBytes: 0,
  };
}

/**
 * The name the *host* answers to, or an empty string when it cannot be known.
 *
 * `os.hostname()` inside a container returns the container id — useless for telling machines
 * apart, and actively misleading in a dashboard. So when running containerised the answer comes
 * from the host's own `/etc/hostname` through the bind mount, and if that file is empty (which
 * is normal: systemd can carry a transient hostname with nothing on disk) the honest answer is
 * nothing at all. `/proc/sys/kernel/hostname` is no help — it is UTS-namespaced, so reading it
 * through `hostRoot` still returns the container's name.
 */
async function readHostname(hostRoot: string): Promise<string> {
  if (hostRoot === '') return osHostname();
  const text = await readTextOrNull(join(hostRoot, 'etc/hostname'));
  return text?.split('\n')[0]?.trim() ?? '';
}

async function measureDisk(mount: MountEntry): Promise<DiskReading | DiskError> {
  try {
    const stats = await statfs(mount.source);
    const blockSize = Number(stats.bsize);
    const totalBytes = Number(stats.blocks) * blockSize;
    // A filesystem reporting zero blocks is a pseudo-filesystem the ignore list did not know
    // about. Dropping it beats charting a 0-byte disk.
    if (totalBytes <= 0) return { path: mount.path, error: 'reports zero blocks' };

    return {
      path: mount.path,
      device: mount.device,
      fstype: mount.fstype,
      totalBytes,
      usedBytes: (Number(stats.blocks) - Number(stats.bfree)) * blockSize,
      availableBytes: Number(stats.bavail) * blockSize,
    };
  } catch (error) {
    return { path: mount.path, error: error instanceof Error ? error.message : String(error) };
  }
}

function isDiskError(value: DiskReading | DiskError): value is DiskError {
  return 'error' in value;
}

/** Takes one complete reading of the host: CPU counters, memory, and every real filesystem. */
export async function readHost(options: ReadOptions = {}): Promise<HostReading> {
  const hostRoot = options.hostRoot ?? '';

  // Always this process's own /proc. procfs answers from the caller's namespace, so reading it
  // through `hostRoot` returns exactly the same bytes — and the mount table it returns is the
  // one that has `hostRoot` in it, which is what the disk paths have to be resolved against.
  const mountsText = await readTextOrNull('/proc/mounts');
  const mounts: MountEntry[] =
    mountsText === null
      ? (options.fallbackPaths ?? ['/']).map((path) => ({
          device: path,
          path,
          source: path,
          fstype: 'unknown',
        }))
      : parseMounts(mountsText, hostRoot);

  const [cpu, memory, measured, hostname] = await Promise.all([
    readCpu(),
    readMemory(),
    Promise.all(mounts.map((mount) => measureDisk(mount))),
    readHostname(hostRoot),
  ]);

  const [uptimeSeconds, load] = [Math.round(uptime()), loadavg()];

  return {
    hostname,
    uptimeSeconds,
    loadavg: [load[0] ?? 0, load[1] ?? 0, load[2] ?? 0],
    cpu,
    memory,
    disks: measured.filter((entry): entry is DiskReading => !isDiskError(entry)),
    diskErrors: measured.filter(isDiskError),
  };
}
