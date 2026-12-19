import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AlertInput } from '../alerts/alert.types.js';
import type { AlertsService } from '../alerts/alerts.service.js';
import type { WatchcatConfigService } from '../config/config.service.js';
import type { AgentClient } from '../hosts/agent.client.js';
import type { ResolvedHost } from '../hosts/host.types.js';
import type { HostsService } from '../hosts/hosts.service.js';
import type { AgentSnapshot } from '../hosts/snapshot.schema.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { SystemService } from './system.service.js';

const GB = 1024 ** 3;

const HOST: ResolvedHost = {
  name: 'app-a',
  transport: { kind: 'agent', agentUrl: 'http://10.0.0.11:9797', token: 't' },
  endpoint: 'http://10.0.0.11:9797',
  implicit: false,
};

interface SnapshotOptions {
  /** Cumulative counters; usage is the delta between two of these. */
  cpu?: { total: number; idle: number } | null;
  memoryAvailableBytes?: number;
  disks?: { path: string; usedBytes: number; availableBytes: number }[];
}

function snapshot(options: SnapshotOptions = {}): AgentSnapshot {
  const disks = options.disks ?? [{ path: '/', usedBytes: 10 * GB, availableBytes: 90 * GB }];
  return {
    protocolVersion: 1,
    agent: { version: '0.1.0', startedAt: '2026-09-08T00:00:00Z', accessLog: null },
    at: '2026-09-08T00:01:00Z',
    host: {
      hostname: 'app-a',
      uptimeSeconds: 86_400,
      loadavg: [1, 2, 3],
      cpu:
        options.cpu === undefined
          ? { count: 4, total: 1000, idle: 900 }
          : options.cpu && { count: 4, ...options.cpu },
      memory: {
        totalBytes: 16 * GB,
        availableBytes: options.memoryAvailableBytes ?? 12 * GB,
        freeBytes: 2 * GB,
        swapTotalBytes: 0,
        swapFreeBytes: 0,
      },
      disks: disks.map((disk) => ({
        path: disk.path,
        device: '/dev/sda1',
        fstype: 'ext4',
        totalBytes: disk.usedBytes + disk.availableBytes,
        usedBytes: disk.usedBytes,
        availableBytes: disk.availableBytes,
      })),
      diskErrors: [],
    },
    containers: [],
    containerError: null,
  };
}

interface StatusRow {
  ok: boolean;
  error: string | null;
}

interface MetricRow {
  cpuPercent: number | null;
  memoryPercent: number | null;
  diskPercent: number | null;
}

function harness(overrides: Record<string, unknown> = {}, unreachableAfterSeconds = 0) {
  const metrics: MetricRow[] = [];
  const diskRows = new Map<string, Record<string, unknown>>();
  const statuses = new Map<string, StatusRow>();

  const prisma = {
    hostStatus: {
      upsert: vi.fn(
        async ({
          where,
          create,
          update,
        }: {
          where: { host: string };
          create: Record<string, unknown>;
          update: Record<string, unknown>;
        }) => {
          const merged = { ...(statuses.get(where.host) ?? {}), ...create, ...update };
          statuses.set(where.host, merged as StatusRow);
        },
      ),
      findMany: vi.fn(async () => [...statuses.keys()].map((host) => ({ host }))),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    hostDisk: {
      upsert: vi.fn(
        async ({
          where,
          create,
        }: {
          where: { host_path: { host: string; path: string } };
          create: Record<string, unknown>;
        }) => {
          diskRows.set(`${where.host_path.host}:${where.host_path.path}`, create);
        },
      ),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    hostMetric: {
      create: vi.fn(async ({ data }: { data: MetricRow }) => {
        metrics.push(data);
      }),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
  } as unknown as PrismaService;

  const raised: AlertInput[] = [];
  const resolved: string[] = [];
  const active = new Map<string, AlertInput>();
  const resolveOthers = vi.fn(async () => undefined);
  const alerts = {
    findOpen: async (fingerprint: string) => active.get(fingerprint) ?? null,
    raise: vi.fn(async (input: AlertInput) => {
      active.set(input.fingerprint, input);
      raised.push(input);
    }),
    resolve: vi.fn(async (fingerprint: string) => {
      active.delete(fingerprint);
      resolved.push(fingerprint);
    }),
    resolveOthers,
    resolveForRemovedTargets: vi.fn(async () => undefined),
  } as unknown as AlertsService;

  const config = {
    sourcePath: '/etc/watchcat/watchcat.yml',
    alerts: { unreachableAfterSeconds },
    system: {
      enabled: true,
      intervalSeconds: 60,
      retentionDays: 14,
      disk: { include: ['*'], exclude: [], warnPercent: 80, criticalPercent: 90 },
      cpu: { warnPercent: 85, criticalPercent: 95, forMinutes: 0 },
      memory: { warnPercent: 85, criticalPercent: 95, forMinutes: 0 },
      ...overrides,
    },
  } as unknown as WatchcatConfigService;

  const snapshots: (AgentSnapshot | Error)[] = [];
  const agents = {
    snapshot: vi.fn(async () => {
      const next = snapshots.shift();
      if (next === undefined) throw new Error('no snapshot queued');
      if (next instanceof Error) throw next;
      return next;
    }),
    forget: vi.fn(),
  } as unknown as AgentClient;

  const hosts = { hosts: [HOST], resourceHosts: [HOST] } as unknown as HostsService;
  const service = new SystemService(config, prisma, alerts, hosts, agents);

  return { service, snapshots, raised, resolved, metrics, diskRows, statuses, resolveOthers };
}

describe('SystemService CPU usage', () => {
  it('reports nothing on the first poll, because usage is a delta', async () => {
    const h = harness();
    h.snapshots.push(snapshot({ cpu: { total: 1000, idle: 900 } }));

    await h.service.poll();

    expect(h.metrics[0]?.cpuPercent).toBeNull();
    expect(h.raised).toEqual([]);
  });

  it('reports usage once two readings exist', async () => {
    const h = harness();
    // 1000 ticks elapsed, 900 idle -> 10%.
    h.snapshots.push(snapshot({ cpu: { total: 1000, idle: 900 } }));
    h.snapshots.push(snapshot({ cpu: { total: 2000, idle: 1800 } }));

    await h.service.poll();
    await h.service.poll();

    expect(h.metrics[1]?.cpuPercent).toBe(10);
  });

  it('does not report an average spanning an outage', async () => {
    const h = harness();
    h.snapshots.push(snapshot({ cpu: { total: 1000, idle: 900 } }));
    h.snapshots.push(new Error('ECONNREFUSED'));
    h.snapshots.push(snapshot({ cpu: { total: 100_000, idle: 90_000 } }));

    await h.service.poll();
    await h.service.poll();
    await h.service.poll();

    // The baseline was dropped when the host went away, so the poll after recovery has none.
    expect(h.metrics.at(-1)?.cpuPercent).toBeNull();
  });
});

describe('SystemService thresholds', () => {
  it('raises a warning, then escalates to critical as its own state', async () => {
    const h = harness();
    h.snapshots.push(snapshot({ cpu: { total: 1000, idle: 1000 } }));
    // 1000 elapsed, 100 idle -> 90%: warning.
    h.snapshots.push(snapshot({ cpu: { total: 2000, idle: 1100 } }));
    // 1000 elapsed, 20 idle -> 98%: critical.
    h.snapshots.push(snapshot({ cpu: { total: 3000, idle: 1120 } }));

    await h.service.poll();
    await h.service.poll();
    await h.service.poll();

    const cpu = h.raised.filter((a) => a.fingerprint === 'system:app-a:cpu');
    expect(cpu.map((a) => a.state)).toEqual(['warning', 'critical']);
    expect(cpu.map((a) => a.severity)).toEqual(['warning', 'critical']);
    expect(cpu[0]?.kind).toBe('system');
    expect(cpu[0]?.targetKey).toBe('app-a');
  });

  it('waits out the sustain window before saying anything', async () => {
    const h = harness({
      cpu: { warnPercent: 85, criticalPercent: 95, forMinutes: 3 },
      memory: { warnPercent: 85, criticalPercent: 95, forMinutes: 0 },
    });
    for (let i = 0; i <= 4; i += 1) {
      // Every poll after the first is 100% busy.
      h.snapshots.push(snapshot({ cpu: { total: 1000 * (i + 1), idle: 1000 } }));
    }

    await h.service.poll();
    await h.service.poll();
    expect(h.raised).toEqual([]);
    await h.service.poll();
    expect(h.raised).toEqual([]);
    await h.service.poll();

    expect(h.raised.map((a) => a.fingerprint)).toEqual(['system:app-a:cpu']);
  });

  it('resolves as soon as the reading comes back in band', async () => {
    const h = harness();
    h.snapshots.push(snapshot({ cpu: { total: 1000, idle: 1000 } }));
    h.snapshots.push(snapshot({ cpu: { total: 2000, idle: 1000 } }));
    h.snapshots.push(snapshot({ cpu: { total: 3000, idle: 2000 } }));

    await h.service.poll();
    await h.service.poll();
    await h.service.poll();

    expect(h.resolved).toContain('system:app-a:cpu');
  });

  it('alerts on a full disk immediately, with no sustain window', async () => {
    const h = harness();
    h.snapshots.push(snapshot({ disks: [{ path: '/', usedBytes: 95 * GB, availableBytes: 1 * GB }] }));

    await h.service.poll();

    const disk = h.raised.find((a) => a.fingerprint === 'system:app-a:disk:/');
    expect(disk?.state).toBe('critical');
    expect(disk?.title).toMatch(/99\.0% full/);
    expect(disk?.message).toMatch(/95\.0 GB of 96\.0 GB used/);
  });

  it('keeps a disk incident open across small dips on either threshold', async () => {
    const h = harness();
    const root = 'system:app-a:disk:/';
    const poll = async (usedBytes: number) => {
      h.snapshots.push(
        snapshot({ disks: [{ path: '/', usedBytes, availableBytes: 1000 - usedBytes }] }),
      );
      await h.service.poll();
    };

    await poll(799);
    expect(h.raised).toHaveLength(0);
    h.resolved.length = 0;
    for (const used of [800, 799, 800, 900, 899, 900, 890, 791]) await poll(used);
    expect(h.resolved).not.toContain(root);
    expect(h.raised.filter((a) => a.fingerprint === root).map((a) => a.state)).toEqual([
      'warning', 'warning', 'warning', 'critical', 'critical', 'critical', 'warning', 'warning',
    ]);

    await poll(790);
    expect(h.resolved).toContain(root);
  });

  it('alerts on memory pressure using availability, not free memory', async () => {
    const h = harness();
    // 1 GB of 16 available -> 93.8% used, though 2 GB is "free".
    h.snapshots.push(snapshot({ memoryAvailableBytes: 1 * GB }));

    await h.service.poll();

    const memory = h.raised.find((a) => a.fingerprint === 'system:app-a:memory');
    expect(memory?.state).toBe('warning');
    expect(memory?.message).toMatch(/15\.0 GB of 16\.0 GB in use/);
  });
});

describe('SystemService disk selection', () => {
  it('watches only the mount points the config asks for', async () => {
    const h = harness({
      disk: { include: ['*'], exclude: ['/boot*'], warnPercent: 80, criticalPercent: 90 },
    });
    h.snapshots.push(
      snapshot({
        disks: [
          { path: '/', usedBytes: 10 * GB, availableBytes: 90 * GB },
          { path: '/boot/efi', usedBytes: 99 * GB, availableBytes: 1 * GB },
        ],
      }),
    );

    await h.service.poll();

    expect([...h.diskRows.keys()]).toEqual(['app-a:/']);
    expect(h.raised).toEqual([]);
  });

  it('charts the fullest watched filesystem', async () => {
    const h = harness();
    h.snapshots.push(
      snapshot({
        disks: [
          { path: '/', usedBytes: 10 * GB, availableBytes: 90 * GB },
          { path: '/data', usedBytes: 70 * GB, availableBytes: 30 * GB },
        ],
      }),
    );

    await h.service.poll();

    expect(h.metrics[0]?.diskPercent).toBe(70);
  });
});

describe('SystemService when a host cannot be read', () => {
  it('records the failure and says how to check it', async () => {
    const h = harness();
    h.snapshots.push(new Error('ECONNREFUSED 10.0.0.11:9797'));

    await h.service.poll();

    const alert = h.raised.find((a) => a.fingerprint === 'system:app-a:unreachable');
    expect(alert?.severity).toBe('warning');
    expect(alert?.message).toMatch(/WATCHCAT_AGENT_TOKEN/);
    expect(h.statuses.get('app-a')?.ok).toBe(false);
    // No sample is written: an unread host has no readings, and a gap in the chart is the truth.
    expect(h.metrics).toEqual([]);
  });

  it('resolves the failure once the host answers again', async () => {
    const h = harness();
    h.snapshots.push(new Error('ECONNREFUSED'));
    h.snapshots.push(snapshot());

    await h.service.poll();
    await h.service.poll();

    expect(h.resolved).toContain('system:app-a:unreachable');
    expect(h.statuses.get('app-a')?.ok).toBe(true);
  });

  it('says what the network failure was wrapping', async () => {
    const h = harness();
    const cause = Object.assign(new Error('Connect Timeout Error'), {
      code: 'UND_ERR_CONNECT_TIMEOUT',
    });
    h.snapshots.push(new TypeError('fetch failed', { cause }));

    await h.service.poll();

    expect(h.statuses.get('app-a')?.error).toMatch(/fetch failed.*UND_ERR_CONNECT_TIMEOUT/);
    expect(h.raised[0]?.message).toMatch(/UND_ERR_CONNECT_TIMEOUT/);
  });
});

describe('SystemService grace before paging an unreachable host', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not page a drop that recovers inside the grace', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-05T08:49:00Z'));
    const h = harness({}, 90);
    h.snapshots.push(new Error('timeout'), new Error('timeout'), snapshot());

    await h.service.poll();
    expect(h.statuses.get('app-a')?.ok).toBe(false); // the dashboard still says so at once
    vi.setSystemTime(new Date('2026-10-05T08:50:00Z'));
    await h.service.poll();
    vi.setSystemTime(new Date('2026-10-05T08:51:00Z'));
    await h.service.poll();

    expect(h.raised.filter((a) => a.fingerprint === 'system:app-a:unreachable')).toEqual([]);
  });

  it('pages once the host has been failing for the whole grace', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-05T08:49:00Z'));
    const h = harness({}, 90);
    h.snapshots.push(new Error('timeout'), new Error('timeout'), new Error('timeout'));

    await h.service.poll();
    vi.setSystemTime(new Date('2026-10-05T08:50:00Z'));
    await h.service.poll();
    expect(h.raised).toEqual([]);
    vi.setSystemTime(new Date('2026-10-05T08:51:00Z'));
    await h.service.poll();

    expect(h.raised.map((a) => a.fingerprint)).toEqual(['system:app-a:unreachable']);
  });

  it('starts the clock over after a recovery', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-05T08:49:00Z'));
    const h = harness({}, 90);
    h.snapshots.push(new Error('timeout'), snapshot(), new Error('timeout'));

    await h.service.poll();
    vi.setSystemTime(new Date('2026-10-05T08:50:00Z'));
    await h.service.poll();
    vi.setSystemTime(new Date('2026-10-05T08:51:00Z'));
    await h.service.poll();

    expect(h.raised).toEqual([]);
  });
});
