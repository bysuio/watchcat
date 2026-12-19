import { describe, expect, it, vi } from 'vitest';
import type { AlertInput } from '../alerts/alert.types.js';
import type { AlertsService } from '../alerts/alerts.service.js';
import type { WatchcatConfigService } from '../config/config.service.js';
import type { FailoverService } from '../failover/failover.service.js';
import type { AgentClient } from '../hosts/agent.client.js';
import type { ResolvedHost } from '../hosts/host.types.js';
import type { HostsService } from '../hosts/hosts.service.js';
import type { AgentSnapshot } from '../hosts/snapshot.schema.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { clientOptions, DockerService } from './docker.service.js';

type Row = { host: string; name: string };

const STORED: Row[] = [
  { host: 'local', name: 'web' },
  { host: 'local', name: 'db-primary' },
  { host: 'local', name: 'db-replica' },
  { host: 'local', name: 'watchcat-api' },
];

function implicitLocal(): ResolvedHost {
  return {
    name: 'local',
    transport: { kind: 'local', dockerUrl: null, dockerSocketPath: '/var/run/docker.sock' },
    endpoint: '/var/run/docker.sock',
    implicit: true,
  };
}

function dockerHost(name: string, url: string): ResolvedHost {
  return { name, transport: { kind: 'docker', url }, endpoint: url, implicit: false };
}

function agentHost(name: string, agentUrl: string): ResolvedHost {
  return {
    name,
    transport: { kind: 'agent', agentUrl, token: 'token' },
    endpoint: agentUrl,
    implicit: false,
  };
}

function hostsOf(...hosts: ResolvedHost[]): HostsService {
  return { hosts } as unknown as HostsService;
}

const noAgents = { snapshot: vi.fn() } as unknown as AgentClient;
const noFailover = {
  hostObserved: vi.fn(async () => undefined),
  hostBlind: vi.fn(),
  hostUnreachable: vi.fn(async () => undefined),
} as unknown as FailoverService;

interface DockerOptions {
  enabled: boolean;
  include: string[];
  exclude: string[];
}

function makeService(docker: DockerOptions, hosts: ResolvedHost[], stored: Row[] = STORED) {
  const forgotten: Row[] = [];
  const prisma = {
    containerStatus: {
      findMany: vi.fn(async () => stored),
      deleteMany: vi.fn(async ({ where }: { where: { OR: Row[] } }) => {
        forgotten.push(...where.OR);
      }),
    },
  } as unknown as PrismaService;

  const resolveForRemovedTargets = vi.fn(async (_kind: string, _keep: string[]) => undefined);
  const alerts = { resolveForRemovedTargets } as unknown as AlertsService;
  const config = {
    sourcePath: '/etc/watchcat/watchcat.yml',
    alerts: { unreachableAfterSeconds: 0 },
    docker: { socketPath: '/var/run/docker.sock', ...docker },
  } as unknown as WatchcatConfigService;

  const service = new DockerService(
    config,
    prisma,
    alerts,
    hostsOf(...hosts),
    noAgents,
    noFailover,
  );
  const prune = () =>
    (service as unknown as { pruneRemovedContainers(): Promise<void> }).pruneRemovedContainers();

  return { prune, forgotten, resolveForRemovedTargets };
}

describe('DockerService boot reconciliation', () => {
  it('forgets containers that the include/exclude rules no longer cover', async () => {
    const { prune, forgotten, resolveForRemovedTargets } = makeService(
      { enabled: true, include: ['*'], exclude: ['db-*', 'watchcat-*'] },
      [implicitLocal()],
    );

    await prune();

    expect(forgotten.map((row) => row.name)).toEqual(['db-primary', 'db-replica', 'watchcat-api']);
    // The daemon alert shares the "container" kind and must survive while polling continues.
    expect(resolveForRemovedTargets).toHaveBeenCalledWith('container', ['web', '_daemon']);
  });

  it('forgets temporary names that docker compose left behind while recreating', async () => {
    const { prune, forgotten, resolveForRemovedTargets } = makeService(
      { enabled: true, include: ['*'], exclude: [] },
      [agentHost('TK', 'http://10.0.0.11:9797')],
      [
        { host: 'TK', name: 'shop' },
        { host: 'TK', name: '50e02e92d532_shop' },
      ],
    );

    await prune();

    expect(forgotten).toEqual([{ host: 'TK', name: '50e02e92d532_shop' }]);
    expect(resolveForRemovedTargets).toHaveBeenCalledWith('container', [
      'TK/shop',
      'TK/_daemon',
    ]);
  });

  it('forgets everything, daemon alert included, when monitoring is turned off', async () => {
    const { prune, forgotten, resolveForRemovedTargets } = makeService(
      { enabled: false, include: ['*'], exclude: [] },
      [implicitLocal()],
    );

    await prune();

    expect(forgotten).toEqual(STORED);
    expect(resolveForRemovedTargets).toHaveBeenCalledWith('container', []);
  });

  it('keeps host-prefixed targets for configured hosts and forgets rows from removed hosts', async () => {
    const { prune, forgotten, resolveForRemovedTargets } = makeService(
      { enabled: true, include: ['*'], exclude: [] },
      [dockerHost('app-1', 'tcp://10.0.0.11:2375'), dockerHost('app-2', 'tcp://10.0.0.12:2375')],
      [
        { host: 'app-1', name: 'web' },
        { host: 'app-2', name: 'web' },
        // Seen through the default socket before `hosts` was configured.
        { host: 'local', name: 'web' },
      ],
    );

    await prune();

    expect(forgotten).toEqual([{ host: 'local', name: 'web' }]);
    expect(resolveForRemovedTargets).toHaveBeenCalledWith('container', [
      'app-1/web',
      'app-2/web',
      'app-1/_daemon',
      'app-2/_daemon',
    ]);
  });

  it('keeps tracking a host that moved from a socket proxy to an agent', async () => {
    const { prune, forgotten } = makeService(
      { enabled: true, include: ['*'], exclude: [] },
      [agentHost('app-1', 'http://10.0.0.11:9797')],
      [{ host: 'app-1', name: 'web' }],
    );

    await prune();

    // The transport changed, the machine did not — its history must survive the switch.
    expect(forgotten).toEqual([]);
  });
});

describe('DockerService.forgetMissingBefore', () => {
  it('forgets only rows missing since before the cutoff, and resolves their alerts', async () => {
    const cutoff = new Date('2026-06-01T00:00:00Z');
    const rows = [
      { host: 'local', name: 'old', state: 'missing', checkedAt: new Date('2026-01-01') },
      { host: 'app-1', name: 'old', state: 'missing', checkedAt: new Date('2026-01-01') },
      { host: 'local', name: 'fresh', state: 'missing', checkedAt: new Date('2026-08-01') },
      { host: 'local', name: 'web', state: 'running', checkedAt: new Date('2026-01-01') },
    ];
    const deleted: Row[] = [];
    const prisma = {
      containerStatus: {
        findMany: vi.fn(async ({ where }: { where: { checkedAt: { lt: Date } } }) =>
          rows.filter((row) => row.state === 'missing' && row.checkedAt < where.checkedAt.lt),
        ),
        deleteMany: vi.fn(async ({ where }: { where: Row }) => {
          deleted.push(where);
        }),
      },
    } as unknown as PrismaService;
    const resolve = vi.fn(async () => undefined);
    const config = {
      sourcePath: '/etc/watchcat/watchcat.yml',
      alerts: { unreachableAfterSeconds: 0 },
      docker: {
        enabled: true,
        socketPath: '/var/run/docker.sock',
        include: ['*'],
        exclude: [],
      },
    } as unknown as WatchcatConfigService;
    const service = new DockerService(
      config,
      prisma,
      { resolve } as unknown as AlertsService,
      hostsOf(dockerHost('app-1', 'tcp://10.0.0.1:2375')),
      noAgents,
      noFailover,
    );

    const count = await service.forgetMissingBefore(cutoff);

    expect(count).toBe(2);
    expect(prisma.containerStatus.findMany).toHaveBeenCalledWith({
      where: { state: 'missing', checkedAt: { lt: cutoff } },
      select: { host: true, name: true },
    });
    expect(deleted).toEqual([
      { host: 'local', name: 'old' },
      { host: 'app-1', name: 'old' },
    ]);
    expect(resolve).toHaveBeenCalledWith('container:app-1/old:missing', 'No longer tracked.');
    expect(resolve).toHaveBeenCalledWith('container:app-1/old:unhealthy', 'No longer tracked.');
  });
});

describe('clientOptions', () => {
  it('maps a unix:// url to a socket path', () => {
    expect(clientOptions('unix:///var/run/docker.sock')).toEqual({
      options: { socketPath: '/var/run/docker.sock' },
      endpointIsSocket: true,
    });
  });

  it('maps tcp:// to plain http on 2375 by default', () => {
    expect(clientOptions('tcp://10.0.0.11')).toEqual({
      options: { host: '10.0.0.11', port: 2375, protocol: 'http' },
      endpointIsSocket: false,
    });
    expect(clientOptions('tcp://proxy:12375').options).toMatchObject({
      host: 'proxy',
      port: 12375,
    });
  });

  it('maps https:// to TLS on 2376 by default', () => {
    expect(clientOptions('https://docker.example.com').options).toEqual({
      host: 'docker.example.com',
      port: 2376,
      protocol: 'https',
    });
  });
});

/** Prisma double that keeps container rows in a map, enough to observe reconcile's effects. */
function pollHarness(
  unreachableAfterSeconds = 0,
  options: { successesBeforeResolve?: number; failoverContainers?: string[] } = {},
) {
  const rows = new Map<string, Row & { state: string; health: string; failStreak: number }>();
  const prisma = {
    containerStatus: {
      findUnique: vi.fn(
        async ({ where }: { where: { host_name: Row } }) =>
          rows.get(`${where.host_name.host}/${where.host_name.name}`) ?? null,
      ),
      // Faithful to Prisma's own upsert: `update` on an existing row, `create` otherwise. A
      // double that always took `create` would reset failStreak every poll, and no test could
      // then reach `failuresBeforeAlert`.
      upsert: vi.fn(
        async ({
          where,
          create,
          update,
        }: {
          where: { host_name: Row };
          create: Row & { state: string; health: string; failStreak: number };
          update: Partial<Row & { state: string; health: string; failStreak: number }>;
        }) => {
          const key = `${where.host_name.host}/${where.host_name.name}`;
          const existing = rows.get(key);
          rows.set(key, existing ? { ...existing, ...update } : { ...create });
        },
      ),
      findMany: vi.fn(async ({ where }: { where: { host: string } }) =>
        [...rows.values()].filter((row) => row.host === where.host),
      ),
      update: vi.fn(),
    },
    containerEvent: { create: vi.fn() },
  } as unknown as PrismaService;

  const raised: AlertInput[] = [];
  const resolved: string[] = [];
  const alerts = {
    raise: vi.fn(async (input: AlertInput) => {
      raised.push(input);
    }),
    resolve: vi.fn(async (fingerprint: string) => {
      resolved.push(fingerprint);
    }),
  } as unknown as AlertsService;

  const config = {
    sourcePath: '/etc/watchcat/watchcat.yml',
    alerts: { unreachableAfterSeconds },
    docker: {
      enabled: true,
      include: ['*'],
      exclude: [],
      failuresBeforeAlert: 2,
      // 1 keeps the tests that are about hosts and include rules to one poll; the recovery tests
      // below set their own.
      successesBeforeResolve: options.successesBeforeResolve ?? 1,
      treatNoHealthcheckAsOk: true,
    },
    failover: {
      targets: options.failoverContainers
        ? [{ record: 'app.example.com', host: 'app-a', containers: options.failoverContainers }]
        : [],
    },
  } as unknown as WatchcatConfigService;

  return { rows, prisma, alerts, config, raised, resolved };
}

describe('DockerService.poll with several hosts', () => {
  function inspection(name: string) {
    return {
      Id: `id-${name}`,
      Name: `/${name}`,
      Config: { Image: 'img' },
      State: {
        Status: 'running',
        Health: { Status: 'healthy' },
        StartedAt: '2026-09-07T00:00:00Z',
      },
      RestartCount: 0,
    };
  }

  it('alerts on the unreachable host and still reconciles the others', async () => {
    const { rows, prisma, alerts, config, raised, resolved } = pollHarness();

    const service = new DockerService(
      config,
      prisma,
      alerts,
      hostsOf(
        dockerHost('app-1', 'tcp://10.0.0.11:2375'),
        dockerHost('app-2', 'tcp://10.0.0.12:2375'),
      ),
      noAgents,
      noFailover,
    );
    const hosts = (service as unknown as { hosts: { docker: unknown }[] }).hosts;
    hosts[0].docker = {
      listContainers: vi.fn(async () => {
        throw new Error('ECONNREFUSED');
      }),
    };
    hosts[1].docker = {
      listContainers: vi.fn(async () => [{ Id: 'id-web', Names: ['/web'] }]),
      getContainer: vi.fn(() => ({ inspect: async () => inspection('web') })),
    };

    await service.poll();

    expect(raised.map((a) => [a.targetKey, a.fingerprint])).toEqual([
      ['app-1/_daemon', 'container:app-1/_daemon:unreachable'],
    ]);
    expect(resolved).toContain('container:app-2/_daemon:unreachable');
    expect(resolved).toContain('container:app-2/web:unhealthy');
    expect([...rows.keys()]).toEqual(['app-2/web']);
    expect(service.status.lastRunAt).not.toBeNull();
  });
});

describe('DockerService.poll over a watchcat agent', () => {
  function snapshot(overrides: Partial<AgentSnapshot> = {}): AgentSnapshot {
    return {
      protocolVersion: 1,
      agent: { version: '0.1.0', startedAt: '2026-09-08T00:00:00Z', accessLog: null },
      at: '2026-09-08T00:01:00Z',
      host: {
        hostname: 'app-a',
        uptimeSeconds: 1000,
        loadavg: [0.1, 0.2, 0.3],
        cpu: { count: 4, total: 1000, idle: 900 },
        memory: {
          totalBytes: 1024,
          availableBytes: 512,
          freeBytes: 256,
          swapTotalBytes: 0,
          swapFreeBytes: 0,
        },
        disks: [],
        diskErrors: [],
      },
      containers: [
        {
          name: 'web',
          containerId: 'id-web',
          image: 'img',
          state: 'running',
          health: 'healthy',
          startedAt: '2026-09-07T00:00:00Z',
          restartCount: 0,
        },
        {
          name: 'worker',
          containerId: 'id-worker',
          image: 'img',
          state: 'exited',
          health: 'none',
          startedAt: null,
          restartCount: 3,
        },
      ],
      containerError: null,
      ...overrides,
    };
  }

  function serviceWith(
    result: AgentSnapshot | Error,
    harness = pollHarness(),
    exclude: string[] = [],
  ) {
    const agents = {
      snapshot: vi.fn(async () => {
        if (result instanceof Error) throw result;
        return result;
      }),
    } as unknown as AgentClient;
    const config = {
      ...harness.config,
      docker: { ...harness.config.docker, exclude },
    } as unknown as WatchcatConfigService;

    return {
      ...harness,
      service: new DockerService(
        config,
        harness.prisma,
        harness.alerts,
        hostsOf(agentHost('app-a', 'http://10.0.0.11:9797')),
        agents,
        noFailover,
      ),
    };
  }

  it('reconciles containers reported by the agent, applying the local include rules', async () => {
    const { service, rows, raised, resolved } = serviceWith(snapshot(), pollHarness(), ['worker']);

    await service.poll();

    // `worker` is excluded by watchcat.yml, not by the agent — policy stays on this side.
    expect([...rows.keys()]).toEqual(['app-a/web']);
    expect(resolved).toContain('container:app-a/web:unhealthy');
    expect(raised).toEqual([]);
  });

  it('ignores the temporary name docker compose gives a container while recreating it', async () => {
    const base = snapshot().containers ?? [];
    const recreating = snapshot({
      containers: [
        { ...base[0], state: 'removing', health: 'unhealthy' },
        { ...base[0], name: '50e02e92d532_web', containerId: 'id-new', state: 'created' },
      ],
    });
    const { service, rows } = serviceWith(recreating);

    await service.poll();

    // `web` covers the swap; the temporary name would page "has disappeared" one poll later.
    expect([...rows.keys()]).toEqual(['app-a/web']);
  });

  it('judges an exited container unhealthy even though the agent said nothing about health', async () => {
    const { service, raised } = serviceWith(snapshot());

    // Two polls: `failuresBeforeAlert` is 2, so the first only starts the streak.
    await service.poll();
    await service.poll();

    expect(raised.map((a) => a.fingerprint)).toContain('container:app-a/worker:unhealthy');
    expect(raised.find((a) => a.targetKey === 'app-a/worker')?.severity).toBe('critical');
  });

  it('tells failover what the agent saw, and that it saw nothing when it was unreachable', async () => {
    const hostObserved = vi.mocked(noFailover.hostObserved);
    const hostBlind = vi.mocked(noFailover.hostBlind);
    const hostUnreachable = vi.mocked(noFailover.hostUnreachable);
    hostObserved.mockClear();
    hostBlind.mockClear();
    hostUnreachable.mockClear();

    await serviceWith(snapshot()).service.poll();
    expect(hostObserved).toHaveBeenCalledWith(
      'app-a',
      new Map([
        ['web', true],
        ['worker', false],
      ]),
    );
    expect(hostBlind).not.toHaveBeenCalled();

    await serviceWith(new Error('ECONNREFUSED')).service.poll();
    expect(hostUnreachable).toHaveBeenCalledWith('app-a');
    expect(hostBlind).not.toHaveBeenCalled();
    expect(hostObserved).toHaveBeenCalledTimes(1);

    // The agent answered and watchcat's own SQLite failed after: the host is not unreachable.
    hostUnreachable.mockClear();
    const brokenStore = pollHarness();
    vi.mocked(brokenStore.prisma.containerStatus.upsert).mockRejectedValue(
      new Error('SQLITE_BUSY'),
    );
    await serviceWith(snapshot(), brokenStore).service.poll();
    expect(hostBlind).toHaveBeenCalledWith('app-a');
    expect(hostUnreachable).not.toHaveBeenCalled();
  });

  it('does not count a container that is still starting as healthy for failover', async () => {
    const hostObserved = vi.mocked(noFailover.hostObserved);
    hostObserved.mockClear();
    const base = snapshot().containers ?? [];
    const starting = snapshot({
      containers: [{ ...base[0], health: 'starting' }],
    });

    const { service, raised } = serviceWith(starting);
    await service.poll();
    await service.poll();

    expect(hostObserved).toHaveBeenLastCalledWith('app-a', new Map([['web', false]]));
    // ...while the container alert still treats it as fine.
    expect(raised).toEqual([]);
  });

  it('raises the daemon alert when the agent cannot be reached', async () => {
    const { service, raised } = serviceWith(new Error('ECONNREFUSED'));

    await service.poll();

    expect(raised.map((a) => a.fingerprint)).toEqual(['container:app-a/_daemon:unreachable']);
    expect(raised[0]?.title).toMatch(/watchcat agent/);
  });

  it('waits out the grace before paging an agent it cannot reach', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-10-05T08:49:30Z'));
      const { service, raised } = serviceWith(new Error('timeout'), pollHarness(90));

      // Four polls 30s apart: the drops seen in practice last under a minute.
      for (let i = 0; i < 3; i++) {
        await service.poll();
        vi.setSystemTime(Date.now() + 30_000);
      }
      expect(raised).toEqual([]);

      await service.poll();
      expect(raised.map((a) => a.fingerprint)).toEqual(['container:app-a/_daemon:unreachable']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('raises the daemon alert when the agent reached us but not its own daemon', async () => {
    const { service, raised } = serviceWith(
      snapshot({ containers: null, containerError: 'connect EACCES /var/run/docker.sock' }),
    );

    await service.poll();

    expect(raised.map((a) => a.fingerprint)).toEqual(['container:app-a/_daemon:unreachable']);
    expect(raised[0]?.message).toMatch(/EACCES/);
  });

  it('stays quiet, and sweeps nothing, when the agent reports resources only', async () => {
    const harness = pollHarness();
    harness.rows.set('app-a/web', {
      host: 'app-a',
      name: 'web',
      state: 'running',
      health: 'healthy',
      failStreak: 0,
    });
    const { service, raised } = serviceWith(
      snapshot({ containers: null, containerError: null }),
      harness,
    );

    await service.poll();

    // The danger this guards: treating "not reported" as "not there" would page that every
    // container on the host had disappeared.
    expect(raised).toEqual([]);
    expect(harness.rows.get('app-a/web')?.state).toBe('running');
  });

  /** A service whose agent reports `web` with each health in turn, one per poll. */
  function webThrough(harness: ReturnType<typeof pollHarness>) {
    const base = (snapshot().containers ?? [])[0];
    let health = 'healthy';
    const agents = {
      snapshot: vi.fn(async () => snapshot({ containers: [{ ...base, health }] })),
    } as unknown as AgentClient;
    const service = new DockerService(
      harness.config,
      harness.prisma,
      harness.alerts,
      hostsOf(agentHost('app-a', 'http://10.0.0.11:9797')),
      agents,
      noFailover,
    );
    return async (...healths: string[]) => {
      for (const next of healths) {
        health = next;
        await service.poll();
      }
    };
  }

  const WEB = 'container:app-a/web:unhealthy';

  it('keeps the alert open through a restart that is still starting', async () => {
    const harness = pollHarness(0, { successesBeforeResolve: 3 });
    const poll = webThrough(harness);

    await poll('unhealthy', 'unhealthy');
    expect(harness.raised.map((a) => a.fingerprint)).toEqual([WEB]);

    // The 2026-11-13 outage: a restart reported `starting`, the alert announced "healthy again",
    // and the database the container could not reach was still unreachable.
    await poll('starting', 'starting', 'starting');
    expect(harness.resolved).not.toContain(WEB);

    // Failing again after the restart is the same incident still going, so it raises on the
    // first bad poll instead of riding out failuresBeforeAlert a second time.
    await poll('unhealthy');
    expect(harness.raised.map((a) => a.fingerprint)).toEqual([WEB, WEB]);
  });

  it('resolves only after successesBeforeResolve healthy polls in a row', async () => {
    const harness = pollHarness(0, { successesBeforeResolve: 3 });
    const poll = webThrough(harness);

    await poll('unhealthy', 'unhealthy', 'healthy', 'healthy', 'unhealthy', 'healthy', 'healthy');
    expect(harness.resolved).not.toContain(WEB);

    // `starting` in between neither counts nor breaks the run.
    await poll('starting', 'healthy');
    expect(harness.resolved.filter((fingerprint) => fingerprint === WEB)).toEqual([WEB]);
  });

  it('raises unhealthy as critical on a container a failover record points at', async () => {
    const served = pollHarness(0, { failoverContainers: ['web'] });
    await webThrough(served)('unhealthy', 'unhealthy');
    expect(served.raised.map((a) => a.severity)).toEqual(['critical']);

    // Anywhere else a running-but-unhealthy container is still a warning.
    const other = pollHarness(0, { failoverContainers: ['api'] });
    await webThrough(other)('unhealthy', 'unhealthy');
    expect(other.raised.map((a) => a.severity)).toEqual(['warning']);
  });
});
