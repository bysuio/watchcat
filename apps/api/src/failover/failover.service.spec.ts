import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AlertInput } from '../alerts/alert.types.js';
import type { AlertsService } from '../alerts/alerts.service.js';
import type { WatchcatConfigService } from '../config/config.service.js';
import type { HostsService } from '../hosts/hosts.service.js';
import { FailoverService, onDrFingerprint, suggestedFingerprint } from './failover.service.js';
import type { DnsClient } from './route53.js';

const RECORD = 'blog.example.net';
const PRIMARY = '203.0.113.10';
const DR = '10.9.9.9';

function harness(
  mode: 'off' | 'suggest' | 'auto',
  current: string | null = PRIMARY,
  extra: { drHost?: string; drContainers?: string[] } = {},
  unreachableForSeconds?: number,
) {
  const config = {
    sourcePath: '/etc/watchcat/watchcat.yml',
    alerts: { discordBot: { token: 't' } },
    docker: { include: ['*'], exclude: [] },
    failover: {
      mode,
      downForSeconds: 180,
      unreachableForSeconds,
      ttl: 60,
      targets: [
        {
          record: RECORD,
          host: 'TK',
          containers: ['blog', 'blog-db'],
          primary: PRIMARY,
          dr: DR,
          ...extra,
        },
      ],
    },
  } as unknown as WatchcatConfigService;

  const raised: AlertInput[] = [];
  const resolved: string[] = [];
  const alerts = {
    raise: vi.fn(async (input: AlertInput) => void raised.push(input)),
    resolve: vi.fn(async (fingerprint: string) => void resolved.push(fingerprint)),
    resolveForRemovedTargets: vi.fn(async () => undefined),
  } as unknown as AlertsService;
  const hosts = { hosts: [{ name: 'TK' }, { name: 'DR' }] } as unknown as HostsService;

  const service = new FailoverService(config, alerts, hosts);
  const point = vi.fn(async (_record: string, ip: string) => {
    value = ip;
  });
  let value = current;
  service.dns = { current: vi.fn(async () => value), point } satisfies DnsClient;

  return { service, raised, resolved, point, alerts };
}

const healthy = new Map([
  ['blog', true],
  ['blog-db', true],
]);
const dbDown = new Map([
  ['blog', true],
  ['blog-db', false],
]);
/** blog-db is not in the poll at all: it has disappeared. */
const dbGone = new Map([['blog', true]]);

describe('FailoverService', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-22T00:00:00Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** One poll, then the clock moves on by a docker interval. */
  async function poll(service: FailoverService, health: Map<string, boolean>) {
    await service.hostObserved('TK', health);
    vi.advanceTimersByTime(30_000);
  }

  it('suggests a switch only after downForSeconds, and moves nothing itself', async () => {
    const { service, raised, point } = harness('suggest');

    for (let i = 0; i < 6; i++) await poll(service, dbDown); // 0s … 150s
    expect(raised).toEqual([]);

    await poll(service, dbDown); // 180s
    expect(raised).toEqual([
      expect.objectContaining({
        kind: 'failover',
        fingerprint: suggestedFingerprint(RECORD),
        state: 'suggested',
        title: expect.stringContaining('TK/blog-db down'),
      }),
    ]);
    expect(point).not.toHaveBeenCalled();
  });

  it('counts a container that has disappeared as down', async () => {
    const { service, point } = harness('auto');
    for (let i = 0; i < 7; i++) await poll(service, dbGone);
    expect(point).toHaveBeenCalledWith(RECORD, DR, 60);
  });

  it('switches once in auto mode and then leaves the record alone', async () => {
    const { service, raised, point } = harness('auto');
    for (let i = 0; i < 12; i++) await poll(service, dbDown);

    expect(point).toHaveBeenCalledTimes(1);
    expect(raised).toEqual([
      expect.objectContaining({ fingerprint: onDrFingerprint(RECORD), state: 'dr' }),
    ]);
  });

  it('never switches back on its own when the primary recovers', async () => {
    const { service, point } = harness('auto');
    for (let i = 0; i < 7; i++) await poll(service, dbDown);
    for (let i = 0; i < 10; i++) await poll(service, healthy);
    expect(point).toHaveBeenCalledTimes(1);
  });

  it('starts over when the host cannot be reached, instead of counting it as down', async () => {
    const { service, point } = harness('auto');
    for (let i = 0; i < 5; i++) await poll(service, dbDown); // 0s … 120s down
    service.hostBlind('TK');
    vi.advanceTimersByTime(60_000);
    for (let i = 0; i < 6; i++) await poll(service, dbDown); // fresh clock: 0s … 150s
    expect(point).not.toHaveBeenCalled();

    await poll(service, dbDown);
    expect(point).toHaveBeenCalledTimes(1);
  });

  it('withdraws the suggestion when the primary recovers before anyone pressed', async () => {
    const { service, resolved } = harness('suggest');
    for (let i = 0; i < 7; i++) await poll(service, dbDown);
    await poll(service, healthy);
    expect(resolved).toContain(suggestedFingerprint(RECORD));
  });

  it('switches from the button, and fails back only while the primary looks healthy', async () => {
    const { service, point, resolved } = harness('suggest');
    await poll(service, dbDown);

    expect(await service.switchToDr(RECORD)).toMatch(/Pointed \*\*blog.example.net\*\* at DR/);
    expect(point).toHaveBeenLastCalledWith(RECORD, DR, 60);

    expect(await service.failBack(RECORD)).toMatch(/stays on DR/);
    expect(point).toHaveBeenCalledTimes(1);

    // A blind poll is not "healthy" either.
    await poll(service, healthy);
    service.hostBlind('TK');
    expect(await service.failBack(RECORD)).toMatch(/stays on DR/);

    await poll(service, healthy);
    expect(await service.failBack(RECORD)).toMatch(/back at TK/);
    expect(point).toHaveBeenLastCalledWith(RECORD, PRIMARY, 60);
    expect(resolved).toContain(onDrFingerprint(RECORD));
  });

  it('reports a refused change and retries it on the next poll', async () => {
    const { service, raised, point } = harness('auto');
    point.mockRejectedValueOnce(new Error('AccessDenied'));
    for (let i = 0; i < 8; i++) await poll(service, dbDown);

    expect(raised[0]).toMatchObject({
      fingerprint: `failover:${RECORD}:error`,
      message: expect.stringContaining('AccessDenied'),
    });
    expect(point).toHaveBeenCalledTimes(2);
    expect(raised[1]).toMatchObject({ fingerprint: onDrFingerprint(RECORD) });
  });

  it('learns at boot that a record already points at DR', async () => {
    const { service, raised, point } = harness('auto', DR);
    await service.start();
    for (let i = 0; i < 8; i++) await poll(service, dbDown);

    expect(raised).toEqual([expect.objectContaining({ fingerprint: onDrFingerprint(RECORD) })]);
    expect(point).not.toHaveBeenCalled();
  });

  it('reports where each record is served from, for the dashboard', async () => {
    const { service } = harness('auto', PRIMARY, { drHost: 'DR' });
    expect(service.status.targets).toEqual([
      expect.objectContaining({ record: RECORD, drHost: 'DR', servingFrom: 'primary' }),
    ]);

    for (let i = 0; i < 7; i++) {
      await service.hostObserved('DR', healthy);
      await poll(service, dbDown);
    }
    expect(service.status.targets[0]?.servingFrom).toBe('dr');

    await poll(service, healthy);
    await service.failBack(RECORD);
    expect(service.status.targets[0]?.servingFrom).toBe('primary');
  });

  it('does nothing at all when off, and clears failover alerts left from before', async () => {
    const { service, point, raised, alerts } = harness('off');
    await service.start();
    for (let i = 0; i < 8; i++) await poll(service, dbDown);

    expect(point).not.toHaveBeenCalled();
    expect(raised).toEqual([]);
    expect(alerts.resolveForRemovedTargets).toHaveBeenCalledWith('failover', []);
  });
  describe('with the DR host watched', () => {
    async function pollBoth(service: FailoverService, dr: Map<string, boolean> | null) {
      if (dr === null) service.hostBlind('DR');
      else await service.hostObserved('DR', dr);
      await poll(service, dbDown);
    }

    it('holds the switch while DR cannot be reached, and makes it once DR answers healthy', async () => {
      const { service, point, raised, resolved } = harness('auto', PRIMARY, { drHost: 'DR' });
      for (let i = 0; i < 8; i++) await pollBoth(service, null);

      expect(point).not.toHaveBeenCalled();
      expect(raised[0]).toMatchObject({
        fingerprint: `failover:${RECORD}:dr-unfit`,
        state: 'unreachable',
        severity: 'critical',
      });

      await pollBoth(service, healthy);
      expect(point).toHaveBeenCalledWith(RECORD, DR, 60);
      expect(resolved).toContain(`failover:${RECORD}:dr-unfit`);
    });

    it('does not switch, or even suggest, while the same container is down on DR', async () => {
      const { service, point, raised } = harness('suggest', PRIMARY, { drHost: 'DR' });
      for (let i = 0; i < 8; i++) await pollBoth(service, dbDown);

      expect(point).not.toHaveBeenCalled();
      expect(raised.map((a) => a.fingerprint)).toEqual(
        Array(raised.length).fill(`failover:${RECORD}:dr-unfit`),
      );
      expect(raised[0]).toMatchObject({
        state: 'down',
        message: expect.stringContaining('DR/blog-db'),
      });
    });

    it('checks drContainers on DR when they are named differently there', async () => {
      const { service, point } = harness('auto', PRIMARY, {
        drHost: 'DR',
        drContainers: ['blog-dr'],
      });
      for (let i = 0; i < 7; i++) await pollBoth(service, new Map([['blog-dr', true]]));
      expect(point).toHaveBeenCalledTimes(1);
    });
  });

  describe('with unreachableForSeconds', () => {
    /** One poll where TK did not answer, DR answered as given, then a docker interval passes. */
    async function silent(service: FailoverService, dr: Map<string, boolean> | null = healthy) {
      if (dr === null) service.hostBlind('DR');
      else await service.hostObserved('DR', dr);
      await service.hostUnreachable('TK');
      vi.advanceTimersByTime(30_000);
    }

    it('moves the record once TK has been silent that long and DR answers healthy', async () => {
      const { service, point, raised } = harness('auto', PRIMARY, { drHost: 'DR' }, 300);
      for (let i = 0; i < 10; i++) await silent(service); // 0s … 270s
      expect(point).not.toHaveBeenCalled();

      await silent(service); // 300s
      expect(point).toHaveBeenCalledWith(RECORD, DR, 60);
      expect(raised).toEqual([
        expect.objectContaining({
          fingerprint: onDrFingerprint(RECORD),
          message: expect.stringContaining('TK unreachable'),
        }),
      ]);
    });

    it('starts over when TK answers in between, as a flapping link does', async () => {
      const { service, point } = harness('auto', PRIMARY, { drHost: 'DR' }, 300);
      for (let i = 0; i < 8; i++) await silent(service); // 0s … 210s
      await poll(service, healthy);
      for (let i = 0; i < 10; i++) await silent(service); // fresh clock: 0s … 270s
      expect(point).not.toHaveBeenCalled();
    });

    it('stays put when DR is silent too: then it is watchcat that is cut off', async () => {
      const { service, point, raised } = harness('auto', PRIMARY, { drHost: 'DR' }, 300);
      for (let i = 0; i < 12; i++) await silent(service, null);
      expect(point).not.toHaveBeenCalled();
      expect(raised[0]).toMatchObject({
        fingerprint: `failover:${RECORD}:dr-unfit`,
        state: 'unreachable',
      });
    });

    it('never moves a record without a drHost on silence alone', async () => {
      const { service, point } = harness('auto', PRIMARY, {}, 300);
      for (let i = 0; i < 12; i++) await silent(service);
      expect(point).not.toHaveBeenCalled();
    });

    it('offers the switch in suggest mode, and fails back only after TK answers healthy', async () => {
      const { service, point, raised } = harness('suggest', PRIMARY, { drHost: 'DR' }, 300);
      for (let i = 0; i < 11; i++) await silent(service);
      expect(point).not.toHaveBeenCalled();
      expect(raised).toEqual([
        expect.objectContaining({
          fingerprint: suggestedFingerprint(RECORD),
          title: expect.stringContaining('TK unreachable'),
        }),
      ]);

      await service.switchToDr(RECORD);
      expect(await service.failBack(RECORD)).toMatch(/stays on DR/);
      await poll(service, healthy);
      expect(await service.failBack(RECORD)).toMatch(/back at TK/);
    });
  });

  it('never moves a record on silence when unreachableForSeconds is not set', async () => {
    const { service, point } = harness('auto', PRIMARY, { drHost: 'DR' });
    for (let i = 0; i < 40; i++) {
      await service.hostObserved('DR', healthy);
      await service.hostUnreachable('TK');
      vi.advanceTimersByTime(30_000);
    }
    expect(point).not.toHaveBeenCalled();
  });
});
