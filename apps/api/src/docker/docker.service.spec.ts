import { describe, expect, it, vi } from 'vitest';
import type { AlertInput } from '../alerts/alert.types.js';
import type { AlertsService } from '../alerts/alerts.service.js';
import type { WatchcatConfigService } from '../config/config.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { clientOptions, DockerService } from './docker.service.js';

type Row = { host: string; name: string };

const STORED: Row[] = [
  { host: 'local', name: 'web' },
  { host: 'local', name: 'db-primary' },
  { host: 'local', name: 'db-replica' },
  { host: 'local', name: 'watchcat-api' },
];

interface DockerOptions {
  enabled: boolean;
  include: string[];
  exclude: string[];
  hosts?: { name: string; url: string }[];
}

function makeService(docker: DockerOptions, stored: Row[] = STORED) {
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
    docker: { socketPath: '/var/run/docker.sock', hosts: [], ...docker },
  } as unknown as WatchcatConfigService;

  const service = new DockerService(config, prisma, alerts);
  const prune = () =>
    (service as unknown as { pruneRemovedContainers(): Promise<void> }).pruneRemovedContainers();

  return { prune, forgotten, resolveForRemovedTargets };
}

describe('DockerService boot reconciliation', () => {
  it('forgets containers that the include/exclude rules no longer cover', async () => {
    const { prune, forgotten, resolveForRemovedTargets } = makeService({
      enabled: true,
      include: ['*'],
      exclude: ['db-*', 'watchcat-*'],
    });

    await prune();

    expect(forgotten.map((row) => row.name)).toEqual(['db-primary', 'db-replica', 'watchcat-api']);
    // The daemon alert shares the "container" kind and must survive while polling continues.
    expect(resolveForRemovedTargets).toHaveBeenCalledWith('container', ['web', '_daemon']);
  });

  it('forgets everything, daemon alert included, when monitoring is turned off', async () => {
    const { prune, forgotten, resolveForRemovedTargets } = makeService({
      enabled: false,
      include: ['*'],
      exclude: [],
    });

    await prune();

    expect(forgotten).toEqual(STORED);
    expect(resolveForRemovedTargets).toHaveBeenCalledWith('container', []);
  });

  it('keeps host-prefixed targets for configured hosts and forgets rows from removed hosts', async () => {
    const { prune, forgotten, resolveForRemovedTargets } = makeService(
      {
        enabled: true,
        include: ['*'],
        exclude: [],
        hosts: [
          { name: 'app-1', url: 'tcp://10.0.0.11:2375' },
          { name: 'app-2', url: 'tcp://10.0.0.12:2375' },
        ],
      },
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
    const rows = new Map<string, Row & { state: string; health: string; failStreak: number }>();
    const prisma = {
      containerStatus: {
        findUnique: vi.fn(
          async ({ where }: { where: { host_name: Row } }) =>
            rows.get(`${where.host_name.host}/${where.host_name.name}`) ?? null,
        ),
        upsert: vi.fn(async ({ create }: { create: Row & { state: string; health: string } }) => {
          rows.set(`${create.host}/${create.name}`, { ...create, failStreak: 0 });
        }),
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
      docker: {
        enabled: true,
        include: ['*'],
        exclude: [],
        failuresBeforeAlert: 2,
        treatNoHealthcheckAsOk: true,
        hosts: [
          { name: 'app-1', url: 'tcp://10.0.0.11:2375' },
          { name: 'app-2', url: 'tcp://10.0.0.12:2375' },
        ],
      },
    } as unknown as WatchcatConfigService;

    const service = new DockerService(config, prisma, alerts);
    const hosts = (service as unknown as { hosts: { name: string; docker: unknown }[] }).hosts;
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
