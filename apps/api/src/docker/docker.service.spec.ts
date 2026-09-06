import { describe, expect, it, vi } from 'vitest';
import type { AlertsService } from '../alerts/alerts.service.js';
import type { WatchcatConfigService } from '../config/config.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { DockerService } from './docker.service.js';

const STORED = ['web', 'db-primary', 'db-replica', 'watchcat-api'];

function makeService(docker: { enabled: boolean; include: string[]; exclude: string[] }) {
  const forgotten: string[] = [];
  const prisma = {
    containerStatus: {
      findMany: vi.fn(async () => STORED.map((name) => ({ name }))),
      deleteMany: vi.fn(async ({ where }: { where: { name: { in: string[] } } }) => {
        forgotten.push(...where.name.in);
      }),
    },
  } as unknown as PrismaService;

  const resolveForRemovedTargets = vi.fn(async (_kind: string, _keep: string[]) => undefined);
  const alerts = { resolveForRemovedTargets } as unknown as AlertsService;
  const config = {
    sourcePath: '/etc/watchcat/watchcat.yml',
    docker: { socketPath: '/var/run/docker.sock', ...docker },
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

    expect(forgotten).toEqual(['db-primary', 'db-replica', 'watchcat-api']);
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
});
