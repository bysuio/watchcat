import { describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../prisma/prisma.service.js';
import { TrafficController } from './traffic.controller.js';
import type { TrafficService } from './traffic.service.js';

const T0 = Date.UTC(2026, 9, 22, 0, 0, 0);
const row = (host: string, minute: number, requests: number, s5xx: number, p95Ms: number) => ({
  host,
  target: 'api',
  bucketStart: new Date(T0 + minute * 60_000),
  requests,
  s2xx: requests - s5xx,
  s3xx: 0,
  s4xx: 0,
  s5xx,
  p95Ms,
});

describe('TrafficController', () => {
  function controller(rows: ReturnType<typeof row>[]) {
    const findMany = vi.fn(async ({ where }: { where: { host?: string } }) =>
      rows.filter((r) => where.host === undefined || r.host === where.host),
    );
    const prisma = { trafficBucket: { findMany } } as unknown as PrismaService;
    return { api: new TrafficController(prisma, {} as TrafficService), findMany };
  }

  it('adds up the hosts that served the same minute, and narrows to one with ?host=', async () => {
    const { api, findMany } = controller([
      row('TK', 0, 20, 0, 40),
      row('DR', 0, 10, 2, 90),
      row('TK', 1, 5, 0, 30),
    ]);
    const from = new Date(T0).toISOString();
    const to = new Date(T0 + 2 * 60_000).toISOString();

    const all = await api.series(undefined, from, to);
    expect(all.series[0]?.points).toEqual([
      expect.objectContaining({ t: T0, requests: 30, s5xx: 2, p95Ms: 90 }),
      expect.objectContaining({ t: T0 + 60_000, requests: 5 }),
    ]);

    const dr = await api.series(undefined, from, to, 'DR');
    expect(findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ host: 'DR' }) }),
    );
    expect(dr.series[0]?.points).toEqual([
      expect.objectContaining({ t: T0, requests: 10, s5xx: 2 }),
    ]);
  });
});
