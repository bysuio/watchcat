import type { SchedulerRegistry } from '@nestjs/schedule';
import { describe, expect, it, vi } from 'vitest';
import type { AlertsService } from '../alerts/alerts.service.js';
import type { SslTargetConfig } from '../config/config.schema.js';
import type { WatchcatConfigService } from '../config/config.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { SslService } from './ssl.service.js';

const STORED = [
  { host: 'kept.example.com', port: 443 },
  { host: 'gone.example.com', port: 443 },
  { host: 'gone.example.com', port: 8443 },
];

function makeService(sourcePath: string | null = '/etc/watchcat/watchcat.yml') {
  const deleted: string[] = [];
  const prisma = {
    certStatus: {
      findMany: vi.fn(async () => STORED),
      deleteMany: vi.fn(async ({ where }: { where: { OR: { host: string; port: number }[] } }) => {
        deleted.push(...where.OR.map((row) => `${row.host}:${row.port}`));
      }),
    },
  } as unknown as PrismaService;

  const resolveForRemovedTargets = vi.fn(async (_kind: string, _keep: string[]) => undefined);
  const alerts = { resolveForRemovedTargets } as unknown as AlertsService;
  const config = { sourcePath, ssl: {} } as unknown as WatchcatConfigService;
  const scheduler = { addCronJob: vi.fn() } as unknown as SchedulerRegistry;

  const service = new SslService(config, prisma, alerts, scheduler);
  // Exercised directly rather than through onModuleInit, which would also arm the cron and the
  // boot timer and have them dial real hosts.
  const prune = (targets: SslTargetConfig[]) =>
    (
      service as unknown as { pruneRemovedTargets(t: SslTargetConfig[]): Promise<void> }
    ).pruneRemovedTargets(targets);

  return { prune, deleted, resolveForRemovedTargets };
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
