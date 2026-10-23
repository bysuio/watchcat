import type { SchedulerRegistry } from '@nestjs/schedule';
import { describe, expect, it, vi } from 'vitest';
import type { AlertsService } from '../alerts/alerts.service.js';
import type { SslTargetConfig } from '../config/config.schema.js';
import type { WatchcatConfigService } from '../config/config.service.js';
import type { HostsService } from '../hosts/hosts.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { inspectCertificate } from './ssl.checker.js';
import { SslService } from './ssl.service.js';

vi.mock('./ssl.checker.js', () => ({
  inspectCertificate: vi.fn(async () => ({ ok: true, daysLeft: 90, notAfter: new Date() })),
}));

const STORED = [
  { host: 'kept.example.com', port: 443, via: '' },
  { host: 'gone.example.com', port: 443, via: '' },
  { host: 'gone.example.com', port: 8443, via: '' },
];

const HOSTS = {
  hosts: [
    { name: 'TK', transport: { kind: 'agent', agentUrl: 'https://example.net/watchcat-agent' } },
    { name: 'DR', transport: { kind: 'agent', agentUrl: 'https://dr.example.net/watchcat-agent' } },
    { name: 'box', transport: { kind: 'local' } },
  ],
} as unknown as HostsService;

function makeService(sourcePath: string | null = '/etc/watchcat/watchcat.yml', stored = STORED) {
  const deleted: string[] = [];
  const upserts: unknown[] = [];
  const prisma = {
    certStatus: {
      findMany: vi.fn(async () => stored),
      deleteMany: vi.fn(
        async ({ where }: { where: { OR: { host: string; port: number; via: string }[] } }) => {
          deleted.push(
            ...where.OR.map((row) => `${row.via ? `${row.via}/` : ''}${row.host}:${row.port}`),
          );
        },
      ),
      upsert: vi.fn(async (args: unknown) => void upserts.push(args)),
    },
  } as unknown as PrismaService;

  const resolveForRemovedTargets = vi.fn(async (_kind: string, _keep: string[]) => undefined);
  const alerts = {
    resolveForRemovedTargets,
    raise: vi.fn(),
    resolveOthers: vi.fn(),
  } as unknown as AlertsService;
  const ssl = { targets: [] as SslTargetConfig[], timeoutMs: 1_000, warnDays: [14] };
  const config = { sourcePath, ssl } as unknown as WatchcatConfigService;
  const scheduler = { addCronJob: vi.fn() } as unknown as SchedulerRegistry;

  const service = new SslService(config, prisma, alerts, scheduler, HOSTS);
  // Exercised directly rather than through onModuleInit, which would also arm the cron and the
  // boot timer and have them dial real hosts.
  const prune = (targets: SslTargetConfig[]) =>
    (
      service as unknown as { pruneRemovedTargets(t: SslTargetConfig[]): Promise<void> }
    ).pruneRemovedTargets(targets);

  return { service, ssl, prune, deleted, upserts, resolveForRemovedTargets };
}

describe('SslService boot reconciliation', () => {
  it('forgets targets that were removed from the config, and closes their alerts', async () => {
    const { prune, deleted, resolveForRemovedTargets } = makeService();

    await prune([{ host: 'kept.example.com', port: 443 }]);

    expect(deleted).toEqual(['gone.example.com:443', 'gone.example.com:8443']);
    expect(resolveForRemovedTargets).toHaveBeenCalledWith('ssl', ['kept.example.com:443']);
  });

  it('forgets every stored target when SSL monitoring is turned off', async () => {
    const { prune, deleted, resolveForRemovedTargets } = makeService();

    await prune([]);

    expect(deleted).toHaveLength(3);
    expect(resolveForRemovedTargets).toHaveBeenCalledWith('ssl', []);
  });

  it('touches nothing when running with defaults because no config file was found', async () => {
    const { prune, deleted, resolveForRemovedTargets } = makeService(null);

    await prune([]);

    expect(deleted).toHaveLength(0);
    expect(resolveForRemovedTargets).not.toHaveBeenCalled();
  });
});

describe('SslService per host', () => {
  it('checks a name on each listed host by dialling its agent address, with the name as SNI', async () => {
    const { service, ssl, upserts } = makeService();
    ssl.targets = [{ host: 'example.net', port: 443, hosts: ['TK', 'DR', 'box'] }];

    await service.runAll();

    expect(vi.mocked(inspectCertificate).mock.calls).toEqual([
      ['example.net', 443, expect.objectContaining({ serverName: 'example.net' })],
      ['dr.example.net', 443, expect.objectContaining({ serverName: 'example.net' })],
    ]);
    // `box` has no agent, so nothing to dial: skipped, not quietly checked through DNS.
    expect(upserts.map((u) => (u as { where: unknown }).where)).toEqual([
      { host_port_via: { host: 'example.net', port: 443, via: 'TK' } },
      { host_port_via: { host: 'example.net', port: 443, via: 'DR' } },
    ]);
  });

  it('keeps per-host rows on boot and forgets the DNS row they replaced', async () => {
    const { prune, deleted, resolveForRemovedTargets } = makeService(undefined, [
      { host: 'example.net', port: 443, via: '' },
      { host: 'example.net', port: 443, via: 'TK' },
      { host: 'example.net', port: 443, via: 'DR' },
    ]);

    await prune([{ host: 'example.net', port: 443, hosts: ['TK', 'DR'] }]);

    expect(deleted).toEqual(['example.net:443']);
    expect(resolveForRemovedTargets).toHaveBeenCalledWith('ssl', [
      'TK/example.net:443',
      'DR/example.net:443',
    ]);
  });
});
