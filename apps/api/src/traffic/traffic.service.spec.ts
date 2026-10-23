import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AlertsService } from '../alerts/alerts.service.js';
import type { WatchcatConfigService } from '../config/config.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import type { AgentClient } from '../hosts/agent.client.js';
import type { HostsService } from '../hosts/hosts.service.js';
import { TrafficService } from './traffic.service.js';

const MINUTE_MS = 60_000;
/** Must exceed the service's EVALUATION_GRACE_MS, so the minute counts as fully read. */
const AFTER_GRACE_MS = MINUTE_MS + 25_000;
/** 2026-08-31T00:10:00Z — an exact minute boundary, so bucket maths is easy to read. */
const T0 = Date.UTC(2026, 7, 31, 0, 10, 0);

interface Row {
  requests: number;
  s5xx: number;
}

function makeDeps() {
  const rows = new Map<string, Row>();

  const prisma = {
    trafficBucket: {
      upsert: vi.fn(async ({ where, create, update }: never) => {
        const args = { where, create, update } as unknown as {
          where: { host_target_bucketStart: { host: string; target: string; bucketStart: Date } };
          create: Row;
          update: Row;
        };
        const { host, target, bucketStart } = args.where.host_target_bucketStart;
        const key = `${host}/${target}@${bucketStart.getTime()}`;
        rows.set(key, { ...(rows.has(key) ? args.update : args.create) });
      }),
      aggregate: vi.fn(async () => ({ _sum: { requests: 0 } })),
      count: vi.fn(async () => 0),
    },
  } as unknown as PrismaService;

  const alerts = {
    raise: vi.fn(async () => undefined),
    resolve: vi.fn(async () => undefined),
    resolveOthers: vi.fn(async () => undefined),
  } as unknown as AlertsService;

  const config = {
    traffic: {
      enabled: true,
      accessLogPath: '/dev/null',
      format: 'json' as const,
      retentionDays: 30,
      captureUnmatched: false,
      targets: [
        {
          name: 'api',
          hosts: ['api.example.com'],
          upstreams: [],
          pathPrefix: [],
          alerts: { errorRatePercent: 5, minRequests: 10 },
        },
      ],
    },
  } as unknown as WatchcatConfigService;

  return { prisma, alerts, config, rows };
}

/** Feeds a line straight into the parser/matcher path, bypassing the file tailer. */
function feed(service: TrafficService, at: number, status: number, host = 'TK'): void {
  const line = JSON.stringify({
    time: new Date(at).toISOString(),
    host: 'api.example.com',
    method: 'GET',
    uri: '/v1/ping',
    status: String(status),
    bytes: '100',
    rt: '0.010',
    upstream: '-',
  });
  (service as unknown as { onLine(line: string, host: string): void }).onLine(line, host);
}

describe('TrafficService bucket lifecycle', () => {
  let deps: ReturnType<typeof makeDeps>;
  let service: TrafficService;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0 + 30_000);
    deps = makeDeps();
    // No agent hosts: these tests drive `onLine` directly and never start a source.
    service = new TrafficService(
      deps.config,
      deps.prisma,
      deps.alerts,
      { hosts: [] } as unknown as HostsService,
      {} as unknown as AgentClient,
    );
    // Wire the matchers without starting a real file tailer.
    (service as unknown as { matchers: unknown }).matchers = [
      {
        name: 'api',
        hosts: [/^api\.example\.com$/],
        upstreams: [],
        pathPrefix: [],
        config: deps.config.traffic.targets[0],
      },
    ];
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** Only the two counters these tests care about; the row carries latency fields too. */
  const rowFor = (minute: number) => {
    const row = deps.rows.get(`TK/api@${minute}`);
    return row && { requests: row.requests, s5xx: row.s5xx };
  };

  it('does not let a late log line overwrite a finished minute', async () => {
    for (let i = 0; i < 500; i += 1) feed(service, T0 + 1_000, 200);
    for (let i = 0; i < 40; i += 1) feed(service, T0 + 1_000, 502);

    vi.setSystemTime(T0 + MINUTE_MS + 1_000);
    await service.flush();
    expect(rowFor(T0)).toEqual({ requests: 540, s5xx: 40 });

    // nginx flushed its log buffer a few seconds after the minute closed.
    feed(service, T0 + 2_000, 200);
    feed(service, T0 + 2_000, 502);
    await service.flush();

    expect(rowFor(T0)).toEqual({ requests: 542, s5xx: 41 });
  });

  it('waits for a minute to be fully read before judging it', async () => {
    // Only the head of the minute has been read when the clock rolls over.
    for (let i = 0; i < 3; i += 1) feed(service, T0 + 1_000, 200);

    vi.setSystemTime(T0 + MINUTE_MS + 1_000);
    await service.flush();
    // 3 requests is under minRequests; judging now would dismiss the minute for good.
    expect(deps.alerts.raise).not.toHaveBeenCalled();

    // The buffered tail arrives: the minute was actually a 5xx burst.
    for (let i = 0; i < 40; i += 1) feed(service, T0 + 55_000, 502);

    vi.setSystemTime(T0 + AFTER_GRACE_MS);
    await service.flush();

    expect(deps.alerts.raise).toHaveBeenCalledTimes(1);
    expect(rowFor(T0)).toEqual({ requests: 43, s5xx: 40 });
  });

  it('evaluates a minute exactly once, so a late line cannot resolve a firing alert', async () => {
    for (let i = 0; i < 20; i += 1) feed(service, T0 + 1_000, 502);

    vi.setSystemTime(T0 + AFTER_GRACE_MS);
    await service.flush();
    expect(deps.alerts.raise).toHaveBeenCalledTimes(1);

    // One late 200 would put a fresh accumulator at 0% errors and resolve the incident.
    feed(service, T0 + 2_000, 200);
    await service.flush();

    expect(deps.alerts.raise).toHaveBeenCalledTimes(1);
    expect(deps.alerts.resolve).not.toHaveBeenCalled();
  });

  it('retries evaluation when the alert write fails, instead of dropping the minute', async () => {
    for (let i = 0; i < 20; i += 1) feed(service, T0 + 1_000, 502);

    const raise = deps.alerts.raise as unknown as ReturnType<typeof vi.fn>;
    raise.mockRejectedValueOnce(new Error('SQLITE_BUSY'));

    vi.setSystemTime(T0 + AFTER_GRACE_MS);
    await service.flush();
    expect(raise).toHaveBeenCalledTimes(1);

    await service.flush();
    expect(raise).toHaveBeenCalledTimes(2);
  });

  it("keeps flushing other buckets when one target's alert rules fail every time", async () => {
    const raise = deps.alerts.raise as unknown as ReturnType<typeof vi.fn>;
    raise.mockRejectedValue(new Error('disk full'));

    for (let i = 0; i < 20; i += 1) feed(service, T0 + 1_000, 502);

    vi.setSystemTime(T0 + AFTER_GRACE_MS);
    await service.flush();

    // A later minute must still reach the database even though the earlier one keeps throwing.
    const later = T0 + 2 * MINUTE_MS;
    vi.setSystemTime(later + 30_000);
    for (let i = 0; i < 7; i += 1) feed(service, later + 1_000, 200);
    await service.flush();

    expect(rowFor(later)).toEqual({ requests: 7, s5xx: 0 });
  });

  it('does not grow the bucket map without bound when evaluation keeps failing', async () => {
    const raise = deps.alerts.raise as unknown as ReturnType<typeof vi.fn>;
    raise.mockRejectedValue(new Error('disk full'));

    for (let i = 0; i < 20; i += 1) feed(service, T0 + 1_000, 502);

    vi.setSystemTime(T0 + AFTER_GRACE_MS);
    await service.flush();

    // Past the eviction window the failing bucket is given up on rather than retried forever.
    vi.setSystemTime(T0 + 10 * MINUTE_MS);
    await service.flush();

    const buckets = (service as unknown as { buckets: Map<string, Map<number, unknown>> }).buckets;
    expect(buckets.get('api')?.has(T0) ?? false).toBe(false);
  });

  it('evaluates a minute that has just ended when shutting down', async () => {
    for (let i = 0; i < 20; i += 1) feed(service, T0 + 1_000, 502);

    // The minute is over but still inside the grace window, so a normal flush leaves it alone.
    vi.setSystemTime(T0 + MINUTE_MS + 5_000);
    await service.flush();
    expect(deps.alerts.raise).not.toHaveBeenCalled();

    // No more lines can arrive once the tailer is stopped, so shutdown must judge it anyway.
    await service.onModuleDestroy();
    expect(deps.alerts.raise).toHaveBeenCalledTimes(1);
  });

  it('drops lines for a minute that has aged out, rather than resurrecting its bucket', async () => {
    for (let i = 0; i < 100; i += 1) feed(service, T0 + 1_000, 200);

    vi.setSystemTime(T0 + AFTER_GRACE_MS);
    await service.flush();

    // Well past the eviction grace window.
    vi.setSystemTime(T0 + 10 * MINUTE_MS);
    await service.flush();

    feed(service, T0 + 2_000, 200);
    await service.flush();

    expect(rowFor(T0)).toEqual({ requests: 100, s5xx: 0 });
  });

  it('keeps writing the minute that is still filling', async () => {
    feed(service, T0 + 1_000, 200);
    await service.flush();
    expect(rowFor(T0)).toEqual({ requests: 1, s5xx: 0 });

    feed(service, T0 + 2_000, 200);
    await service.flush();
    expect(rowFor(T0)).toEqual({ requests: 2, s5xx: 0 });
    expect(deps.alerts.raise).not.toHaveBeenCalled();
  });

  it('stores each host its own row, and judges the alert on the minute as a whole', async () => {
    // TK alone is healthy and DR alone is too quiet to judge (minRequests 10); together they are
    // 30 requests at 33% 5xx. Judged per host, TK would resolve what the whole minute raises.
    for (let i = 0; i < 20; i += 1) feed(service, T0 + 1_000, 200, 'TK');
    for (let i = 0; i < 10; i += 1) feed(service, T0 + 1_000, 502, 'DR');

    vi.setSystemTime(T0 + AFTER_GRACE_MS);
    await service.flush();

    expect(rowFor(T0)).toEqual({ requests: 20, s5xx: 0 });
    const dr = deps.rows.get(`DR/api@${T0}`);
    expect(dr && { requests: dr.requests, s5xx: dr.s5xx }).toEqual({ requests: 10, s5xx: 10 });
    expect(deps.alerts.raise).toHaveBeenCalledTimes(1);
    expect(deps.alerts.raise).toHaveBeenCalledWith(
      expect.objectContaining({ title: expect.stringContaining('33.3%') }),
    );
    expect(deps.alerts.resolve).not.toHaveBeenCalled();
  });
});
