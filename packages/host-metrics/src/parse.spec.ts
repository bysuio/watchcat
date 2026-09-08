import { describe, expect, it } from 'vitest';
import { parseMemInfo, parseMounts, parseProcStat } from './parse.js';

describe('parseProcStat', () => {
  const stat = [
    'cpu  100 20 30 1000 40 5 5 10 60 0',
    'cpu0 50 10 15 500 20 2 3 5 30 0',
    'cpu1 50 10 15 500 20 3 2 5 30 0',
    'intr 12345',
    'ctxt 6789',
  ].join('\n');

  it('sums the first eight fields and counts cores', () => {
    // 100+20+30+1000+40+5+5+10 = 1210. guest (60) is deliberately not added.
    expect(parseProcStat(stat)).toEqual({ count: 2, total: 1210, idle: 1040 });
  });

  it('excludes guest time, which the kernel already counted inside user', () => {
    const withGuest = parseProcStat('cpu  10 0 0 0 0 0 0 0 999999 0\ncpu0 1 0 0 0 0 0 0 0 0 0');
    expect(withGuest?.total).toBe(10);
  });

  it('treats idle as idle + iowait', () => {
    expect(parseProcStat('cpu  0 0 0 70 30 0 0 0\ncpu0 0 0 0 70 30 0 0 0')?.idle).toBe(100);
  });

  it('falls back to one core when only the aggregate line is present', () => {
    expect(parseProcStat('cpu  1 1 1 1 1 1 1 1')?.count).toBe(1);
  });

  it('returns null when there is no aggregate line', () => {
    expect(parseProcStat('intr 1\nctxt 2')).toBeNull();
    expect(parseProcStat('')).toBeNull();
  });

  it('returns null on a truncated or non-numeric line', () => {
    expect(parseProcStat('cpu  1 2')).toBeNull();
    expect(parseProcStat('cpu  a b c d')).toBeNull();
  });
});

describe('parseMemInfo', () => {
  const meminfo = [
    'MemTotal:       16316696 kB',
    'MemFree:          312456 kB',
    'MemAvailable:    9876543 kB',
    'Buffers:          123456 kB',
    'Cached:          6543210 kB',
    'SwapTotal:       2097148 kB',
    'SwapFree:        2097148 kB',
  ].join('\n');

  it('converts kB to bytes', () => {
    const parsed = parseMemInfo(meminfo);
    expect(parsed?.totalBytes).toBe(16316696 * 1024);
    expect(parsed?.availableBytes).toBe(9876543 * 1024);
    expect(parsed?.swapTotalBytes).toBe(2097148 * 1024);
  });

  it('estimates availability on kernels older than MemAvailable', () => {
    const old = ['MemTotal: 1000 kB', 'MemFree: 100 kB', 'Buffers: 50 kB', 'Cached: 200 kB'].join(
      '\n',
    );
    expect(parseMemInfo(old)?.availableBytes).toBe(350 * 1024);
  });

  it('never reports more available than total', () => {
    const skewed = ['MemTotal: 100 kB', 'MemFree: 10 kB', 'MemAvailable: 999 kB'].join('\n');
    expect(parseMemInfo(skewed)?.availableBytes).toBe(100 * 1024);
  });

  it('returns null without MemTotal', () => {
    expect(parseMemInfo('MemFree: 100 kB')).toBeNull();
  });
});

describe('parseMounts, running directly on the host', () => {
  const mounts = [
    'sysfs /sys sysfs rw,nosuid 0 0',
    'proc /proc proc rw,nosuid 0 0',
    'tmpfs /run tmpfs rw,nosuid 0 0',
    '/dev/sda1 / ext4 rw,relatime 0 0',
    '/dev/sdb1 /var/lib/docker xfs rw,relatime 0 0',
    'overlay /var/lib/docker/overlay2/abc/merged overlay rw 0 0',
    '10.0.0.5:/export /mnt/nfs nfs4 rw 0 0',
  ].join('\n');

  it('keeps real filesystems and drops kernel ones', () => {
    expect(parseMounts(mounts).map((m) => m.path)).toEqual(['/', '/var/lib/docker', '/mnt/nfs']);
  });

  it('statfs()es the mount point itself when there is no prefix', () => {
    expect(parseMounts(mounts).map((m) => m.source)).toEqual(['/', '/var/lib/docker', '/mnt/nfs']);
  });

  it('keeps a network filesystem, whose device has no leading slash', () => {
    expect(parseMounts(mounts).find((m) => m.path === '/mnt/nfs')?.fstype).toBe('nfs4');
  });

  it('counts a device mounted twice only once, as df would', () => {
    const bind = ['/dev/sda1 / ext4 rw 0 0', '/dev/sda1 /mnt/bind ext4 rw 0 0'].join('\n');
    expect(parseMounts(bind).map((m) => m.path)).toEqual(['/']);
  });

  it('decodes octal escapes in the mount point', () => {
    const spaced = '/dev/sdc1 /mnt/my\\040disk ext4 rw 0 0';
    expect(parseMounts(spaced)[0]?.path).toBe('/mnt/my disk');
  });

  it('ignores blank and truncated lines', () => {
    expect(parseMounts('\n\n/dev/sda1\n')).toEqual([]);
  });
});

describe('parseMounts, running in a container with the host bind-mounted', () => {
  // procfs answers from the *caller's* mount namespace, so this is what the agent really sees:
  // the host's filesystems already carry the /host prefix, and the container's own plumbing is
  // in the same table. Captured from a running container.
  const mounts = [
    'overlay / overlay rw,relatime,lowerdir=/var/lib/x 0 0',
    'proc /proc proc rw,nosuid,nodev,noexec,relatime 0 0',
    'tmpfs /dev tmpfs rw,nosuid,size=65536k,mode=755 0 0',
    'sysfs /sys sysfs ro,nosuid,nodev,noexec,relatime 0 0',
    'cgroup /sys/fs/cgroup cgroup2 ro,nosuid,nodev,noexec,relatime 0 0',
    '/dev/sda1 /host ext4 ro,relatime 0 0',
    '/dev/sdb1 /host/data xfs ro,relatime 0 0',
    'proc /host/proc proc ro,nosuid,nodev,noexec,relatime 0 0',
    'devtmpfs /host/dev devtmpfs ro,nosuid,noexec,relatime 0 0',
    'shm /host/dev/shm tmpfs ro,nosuid,nodev,noexec,relatime 0 0',
    'tmpfs /host/run tmpfs ro,nosuid,nodev,noexec,relatime 0 0',
    'binfmt_misc /host/proc/sys/fs/binfmt_misc binfmt_misc ro,relatime 0 0',
  ].join('\n');

  it('strips the prefix to recover the path the host knows', () => {
    expect(parseMounts(mounts, '/host').map((m) => m.path)).toEqual(['/', '/data']);
  });

  it('keeps the prefixed path for statfs, which is where the filesystem actually is', () => {
    expect(parseMounts(mounts, '/host').map((m) => m.source)).toEqual(['/host', '/host/data']);
  });

  it('drops the container\'s own overlay root, which measures nothing useful', () => {
    expect(parseMounts(mounts, '/host').some((m) => m.fstype === 'overlay')).toBe(false);
  });

  it('applies the ignore rules to the host path, so /host/proc is still /proc', () => {
    // The bug this pins: judging `/host/proc` against a `/proc/` prefix rule never matches, and
    // procfs turns up as a filesystem to chart.
    const paths = parseMounts(mounts, '/host').map((m) => m.path);
    expect(paths).not.toContain('/proc');
    expect(paths).not.toContain('/dev');
    expect(paths).not.toContain('/run');
  });

  it('ignores a trailing slash on the prefix', () => {
    expect(parseMounts(mounts, '/host/').map((m) => m.path)).toEqual(['/', '/data']);
  });

  it('never produces a doubled prefix', () => {
    // `/host/host/data` exists nowhere; statfs would ENOENT on every filesystem.
    for (const mount of parseMounts(mounts, '/host')) {
      expect(mount.source.startsWith('/host/host')).toBe(false);
    }
  });

  it('drops read-only image formats, which are 100% full by construction', () => {
    const images = [
      '/dev/sda1 /host ext4 ro,relatime 0 0',
      '/dev/root /host/oldroot erofs ro,relatime 0 0',
      '/dev/loop0 /host/snap/core/1 squashfs ro,relatime 0 0',
    ].join('\n');
    expect(parseMounts(images, '/host').map((m) => m.path)).toEqual(['/']);
  });

  it('finds nothing when the bind mount is missing entirely', () => {
    const noBind = ['overlay / overlay rw 0 0', 'proc /proc proc rw 0 0'].join('\n');
    expect(parseMounts(noBind, '/host')).toEqual([]);
  });
});
