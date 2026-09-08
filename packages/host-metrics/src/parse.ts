import type { CpuCounters, MemoryReading } from './types.js';

/**
 * Pseudo-filesystems that have no meaningful size, or whose size only mirrors RAM.
 *
 * An ignore list rather than an allow list: a box with ZFS, bcachefs, or a filesystem that did
 * not exist when this was written should still have its disks measured. The cost of the
 * opposite mistake — silently not watching the filesystem that fills up — is much higher than
 * showing one row too many.
 */
const IGNORED_FSTYPES = new Set([
  'autofs',
  'binfmt_misc',
  'bpf',
  'cgroup',
  'cgroup2',
  'configfs',
  'debugfs',
  'devpts',
  'devtmpfs',
  'efivarfs',
  // Read-only image formats: always exactly 100% full, by construction, forever.
  'erofs',
  'fuse.gvfsd-fuse',
  'fusectl',
  'hugetlbfs',
  'iso9660',
  'mqueue',
  'nsfs',
  'overlay',
  'proc',
  'pstore',
  'ramfs',
  'rpc_pipefs',
  'securityfs',
  'selinuxfs',
  'squashfs',
  'sysfs',
  'tmpfs',
  'tracefs',
]);

/** Mount points that belong to the kernel or to container plumbing, never to the operator. */
const IGNORED_PREFIXES = ['/proc/', '/sys/', '/dev/', '/run/', '/var/lib/docker/'];

export interface MountEntry {
  device: string;
  /** Mount point as the *host* sees it: `/`, `/data`, `/var/lib/docker`. */
  path: string;
  /**
   * Where to `statfs()` it from this process. Identical to `path` outside a container; inside
   * one it keeps the `hostRoot` prefix, because that is where the filesystem is actually
   * reachable.
   */
  source: string;
  fstype: string;
}

/**
 * `/proc/mounts` escapes space, tab, newline and backslash in octal, so a mount point like
 * `/mnt/my disk` arrives as `/mnt/my\040disk`.
 */
function unescapeMountField(value: string): string {
  return value.replace(/\\(\d{3})/g, (_match, octal: string) => String.fromCharCode(parseInt(octal, 8)));
}

/**
 * Parses `/proc/mounts` down to the filesystems worth measuring.
 *
 * `hostRoot` is where the host's tree is bind-mounted when this process runs in a container.
 * The mount table is **always** the reader's own — procfs reports the caller's mount namespace,
 * so reading `<hostRoot>/proc/mounts` returns byte-for-byte what `/proc/mounts` does. The host's
 * filesystems therefore appear in it *already prefixed*: `/` shows up as `/host`, `/data` as
 * `/host/data`. So the prefix is stripped to recover the host path, never prepended — prepending
 * produces `/host/host/data`, which exists nowhere.
 *
 * Everything outside `hostRoot` is the container's own plumbing and is dropped, which is also
 * what excludes the image's overlay root.
 *
 * The same device mounted twice (a bind mount, or `/` also appearing under a snapshot path)
 * yields one entry: `df` would count its bytes once, and so should we. The first mount point
 * wins, which is the shortest-lived assumption that keeps `/` labelled `/`.
 */
export function parseMounts(text: string, hostRoot = ''): MountEntry[] {
  const prefix = hostRoot.replace(/\/+$/, '');
  const seenDevices = new Set<string>();
  const entries: MountEntry[] = [];

  for (const line of text.split('\n')) {
    const fields = line.split(/\s+/);
    if (fields.length < 3) continue;

    const device = unescapeMountField(fields[0] ?? '');
    const source = unescapeMountField(fields[1] ?? '');
    const fstype = fields[2] ?? '';

    if (!source.startsWith('/')) continue;

    let path: string;
    if (prefix === '') {
      path = source;
    } else if (source === prefix) {
      path = '/';
    } else if (source.startsWith(`${prefix}/`)) {
      path = source.slice(prefix.length);
    } else {
      continue;
    }

    // Judged on the host path, not the container one: `/host/proc` has to match the `/proc/`
    // rule, and it only does once the prefix is off.
    if (IGNORED_FSTYPES.has(fstype)) continue;
    if (IGNORED_PREFIXES.some((ignored) => path.startsWith(ignored))) continue;
    // A real filesystem is backed by something addressable. `none`, `udev` and friends are not.
    if (!device.startsWith('/') && !device.includes(':') && !device.includes('/')) continue;
    if (seenDevices.has(device)) continue;

    seenDevices.add(device);
    entries.push({ device, path, source, fstype });
  }

  return entries;
}

/**
 * Parses the aggregate `cpu` line of `/proc/stat`, plus the per-core lines for the CPU count.
 *
 * `guest` and `guest_nice` are excluded from the total on purpose: the kernel already counts
 * them inside `user` and `nice`, so adding them again inflates the denominator and quietly
 * understates usage on any box running VMs.
 */
export function parseProcStat(text: string): CpuCounters | null {
  let total: number | null = null;
  let idle = 0;
  let count = 0;

  for (const line of text.split('\n')) {
    if (!line.startsWith('cpu')) continue;

    const fields = line.trim().split(/\s+/);
    const label = fields[0] ?? '';

    if (label !== 'cpu') {
      if (/^cpu\d+$/.test(label)) count += 1;
      continue;
    }

    const values = fields.slice(1, 9).map(Number);
    if (values.length < 4 || values.some((value) => !Number.isFinite(value))) return null;

    total = values.reduce((sum, value) => sum + value, 0);
    idle = (values[3] ?? 0) + (values[4] ?? 0);
  }

  if (total === null) return null;
  // A uniprocessor kernel still prints `cpu0`; falling back to 1 keeps a per-core view sane.
  return { count: count || 1, total, idle };
}

/** Parses `/proc/meminfo`. Values there are in kB (1024 bytes) despite the `kB` label. */
export function parseMemInfo(text: string): MemoryReading | null {
  const values = new Map<string, number>();

  for (const line of text.split('\n')) {
    const match = /^([A-Za-z_()]+):\s+(\d+)(?:\s+kB)?$/.exec(line.trim());
    if (match) values.set(match[1] as string, Number(match[2]) * 1024);
  }

  const totalBytes = values.get('MemTotal');
  const freeBytes = values.get('MemFree');
  if (totalBytes === undefined || freeBytes === undefined) return null;

  // MemAvailable landed in Linux 3.14. Older kernels get the estimate it replaced.
  const availableBytes =
    values.get('MemAvailable') ??
    freeBytes + (values.get('Buffers') ?? 0) + (values.get('Cached') ?? 0);

  return {
    totalBytes,
    availableBytes: Math.min(availableBytes, totalBytes),
    freeBytes,
    swapTotalBytes: values.get('SwapTotal') ?? 0,
    swapFreeBytes: values.get('SwapFree') ?? 0,
  };
}
