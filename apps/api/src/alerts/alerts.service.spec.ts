import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WatchcatConfigService } from '../config/config.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import type { AlertInput, Notification } from './alert.types.js';
import { AlertsService } from './alerts.service.js';

interface Row {
  id: number;
  kind: string;
  targetKey: string;
  severity: string;
  title: string;
  message: string;
  fingerprint: string;
  state: string | null;
  createdAt: Date;
  notifiedAt: Date | null;
  resolvedAt: Date | null;
  mutedUntil: Date | null;
  threadId?: string | null;
}

/** Just enough of `prisma.alert` for the service: an array with the four query shapes it uses. */
function fakePrisma() {
  const rows: Row[] = [];
  let nextId = 1;

  const matches = (row: Row, where: Record<string, unknown>): boolean => {
    if ('fingerprint' in where) {
      const fp = where.fingerprint as string | { notIn: string[] };
      if (typeof fp === 'string' ? row.fingerprint !== fp : fp.notIn.includes(row.fingerprint)) {
        return false;
      }
    }
    if ('resolvedAt' in where) {
      const wantResolved = where.resolvedAt !== null; // `null` or `{ not: null }`
      if ((row.resolvedAt !== null) !== wantResolved) return false;
    }
    if ('kind' in where && row.kind !== where.kind) return false;
    if ('targetKey' in where) {
      const tk = where.targetKey as string | { notIn: string[] };
      if (typeof tk === 'string' ? row.targetKey !== tk : tk.notIn.includes(row.targetKey)) {
        return false;
      }
    }
    return true;
  };

  const alert = {
    findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
      return [...rows].reverse().find((row) => matches(row, where)) ?? null;
    }),
    findMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) =>
      rows.filter((row) => matches(row, where)),
    ),
    create: vi.fn(
      async ({ data }: { data: Omit<Row, 'id' | 'createdAt' | 'notifiedAt' | 'resolvedAt'> }) => {
        const row: Row = {
          ...data,
          id: nextId++,
          createdAt: new Date(),
          notifiedAt: null,
          resolvedAt: null,
          mutedUntil: null,
        };
        rows.push(row);
        return row;
      },
    ),
    update: vi.fn(async ({ where, data }: { where: { id: number }; data: Partial<Row> }) => {
      const row = rows.find((r) => r.id === where.id);
      if (!row) throw new Error(`no row ${where.id}`);
      Object.assign(row, data);
      return row;
    }),
    findUnique: vi.fn(
      async ({ where }: { where: { id: number } }) => rows.find((r) => r.id === where.id) ?? null,
    ),
    delete: vi.fn(async ({ where }: { where: { id: number } }) => {
      const index = rows.findIndex((r) => r.id === where.id);
      if (index === -1) throw new Error(`no row ${where.id}`);
      return rows.splice(index, 1)[0];
    }),
    deleteMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
      const hit = rows.filter((row) => matches(row, where));
      for (const row of hit) rows.splice(rows.indexOf(row), 1);
      return { count: hit.length };
    }),
    updateMany: vi.fn(
      async ({ where, data }: { where: Record<string, unknown>; data: Partial<Row> }) => {
        const hit = rows.filter((row) => matches(row, where));
        for (const row of hit) Object.assign(row, data);
        return { count: hit.length };
      },
    ),
  };

  return { prisma: { alert } as unknown as PrismaService, rows };
}

function makeService(
  options: {
    cooldownMinutes?: { critical: number; warning: number };
    notifyRecovery?: boolean;
    fail?: boolean;
  } = {},
) {
  const { prisma, rows } = fakePrisma();
  const config = {
    alerts: {
      slack: { webhookUrl: 'https://hooks.slack.test/x' },
      cooldownMinutes: options.cooldownMinutes ?? { critical: 30, warning: 1440 },
      notifyRecovery: options.notifyRecovery ?? true,
    },
  } as unknown as WatchcatConfigService;

  const service = new AlertsService(config, prisma);

  // Replace the real Slack notifier with a recorder, so nothing leaves the test.
  const sent: Notification[] = [];
  const send = vi.fn(async (notification: Notification) => {
    if (options.fail) throw new Error('webhook down');
    sent.push(notification);
  });
  (service as unknown as { notifiers: unknown[] }).notifiers = [{ name: 'fake', send }];

  return { service, rows, sent };
}

const input: AlertInput = {
  kind: 'ssl',
  targetKey: 'api.example.com:443',
  severity: 'warning',
  title: 'Certificate expires in 14 day(s)',
  message: 'soon',
  fingerprint: 'ssl:api.example.com:443:expiry',
  state: 'd14',
};

describe('AlertsService.raise', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 8, 6, 9, 0, 0));
  });

  it('notifies the first time a condition fires, and stays silent while nothing changes', async () => {
    const { service, rows, sent } = makeService();

    await service.raise(input);
    await service.raise(input);
    await service.raise({ ...input, message: 'still soon' });

    expect(sent).toHaveLength(1);
    expect(rows).toHaveLength(1);
    // The stored row is still kept current for the dashboard.
    expect(rows[0].message).toBe('still soon');
  });

  it('re-notifies immediately when the state escalates', async () => {
    const { service, sent } = makeService();

    await service.raise(input);
    await service.raise({ ...input, state: 'd7', severity: 'critical', title: '7 days' });

    expect(sent.map((n) => n.title)).toEqual([input.title, '7 days']);
    expect(sent[1].severity).toBe('critical');
  });

  it('repeats a still-firing condition once the cooldown has passed', async () => {
    const { service, sent } = makeService({ cooldownMinutes: { critical: 30, warning: 30 } });

    await service.raise(input);
    vi.advanceTimersByTime(29 * 60_000);
    await service.raise(input);
    expect(sent).toHaveLength(1);

    vi.advanceTimersByTime(2 * 60_000);
    await service.raise(input);
    expect(sent).toHaveLength(2);
  });

  it('repeats a critical on its own, shorter cooldown', async () => {
    const { service, sent } = makeService();
    const critical: AlertInput = { ...input, severity: 'critical' };

    await service.raise(critical);
    vi.advanceTimersByTime(31 * 60_000);
    await service.raise(critical);

    expect(sent).toHaveLength(2);
  });

  it('holds a warning back for a whole day, when a critical would have repeated', async () => {
    const { service, sent } = makeService();

    await service.raise(input);
    vi.advanceTimersByTime(23 * 60 * 60_000);
    await service.raise(input);
    expect(sent).toHaveLength(1);

    vi.advanceTimersByTime(2 * 60 * 60_000);
    await service.raise(input);
    expect(sent).toHaveLength(2);
  });

  it('repeats on the check that lands on the cooldown, even though the last send took a moment', async () => {
    // The SSL check runs once a day at the same minute. `notifiedAt` is stamped after the
    // webhook answers, so the check three days later is a few hundred ms short of three days.
    const { service, sent } = makeService({ cooldownMinutes: { critical: 30, warning: 3 * 1440 } });
    (
      service as unknown as { notifiers: { send: (n: Notification) => Promise<void> }[] }
    ).notifiers = [
      {
        send: async (n) => {
          vi.advanceTimersByTime(300);
          sent.push(n);
        },
      },
    ];

    await service.raise(input);
    for (let day = 1; day <= 3; day += 1) {
      vi.setSystemTime(Date.UTC(2026, 8, 6 + day, 9, 0, 0, 100));
      await service.raise(input);
    }

    expect(sent).toHaveLength(2);
  });

  it('never repeats when the cooldown for that severity is 0', async () => {
    const { service, sent } = makeService({ cooldownMinutes: { critical: 0, warning: 0 } });

    await service.raise(input);
    vi.advanceTimersByTime(24 * 60 * 60_000);
    await service.raise(input);

    expect(sent).toHaveLength(1);
  });

  it('records the alert even when delivery fails, and retries on the next raise', async () => {
    const { service, rows, sent } = makeService({ fail: true });

    await service.raise(input);
    expect(rows).toHaveLength(1);
    expect(rows[0].notifiedAt).toBeNull();
    expect(sent).toHaveLength(0);

    // Webhook comes back.
    (
      service as unknown as { notifiers: { send: (n: Notification) => Promise<void> }[] }
    ).notifiers = [{ send: async (n) => void sent.push(n) }];
    await service.raise(input);
    expect(sent).toHaveLength(1);
    expect(rows[0].notifiedAt).not.toBeNull();
  });
});

describe('AlertsService.mute', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 8, 6, 9, 0, 0));
  });

  const critical: AlertInput = { ...input, severity: 'critical' };

  it('stops the repeats, and lets them resume once the mute runs out', async () => {
    const { service, rows, sent } = makeService();

    await service.raise(critical);
    expect(sent).toHaveLength(1);

    await service.mute(rows[0].id, 60);
    vi.advanceTimersByTime(31 * 60_000);
    await service.raise(critical);
    expect(sent).toHaveLength(1);

    vi.advanceTimersByTime(30 * 60_000);
    await service.raise(critical);
    expect(sent).toHaveLength(2);
  });

  it('stays silent through an escalation, so the badge does not lie', async () => {
    const { service, rows, sent } = makeService();

    await service.raise(input);
    await service.mute(rows[0].id, 60);
    await service.raise({ ...input, state: 'd7', severity: 'critical' });

    expect(sent).toHaveLength(1);
    // The row is still kept current, so the dashboard shows the escalation.
    expect(rows[0].severity).toBe('critical');
  });

  it('keeps the recovery notice quiet too', async () => {
    const { service, rows, sent } = makeService();

    await service.raise(input);
    await service.mute(rows[0].id, 60);
    await service.resolve(input.fingerprint, 'renewed');

    expect(rows[0].resolvedAt).not.toBeNull();
    expect(sent).toHaveLength(1);
  });

  it('does not carry over to the next time the same condition fires', async () => {
    const { service, rows, sent } = makeService();

    await service.raise(input);
    await service.mute(rows[0].id, 7 * 24 * 60);
    await service.resolve(input.fingerprint);

    await service.raise(input);
    expect(sent).toHaveLength(2);
  });

  it('unmute leaves the announcement to the next poll rather than duplicating it', async () => {
    const { service, rows, sent } = makeService();

    await service.raise(critical);
    await service.mute(rows[0].id, 60);
    await service.unmute(rows[0].id);
    expect(sent).toHaveLength(1);

    vi.advanceTimersByTime(31 * 60_000);
    await service.raise(critical);
    expect(sent).toHaveLength(2);
  });

  it('refuses a duration outside the allowed range, and an already-resolved alert', async () => {
    const { service, rows } = makeService();

    await service.raise(input);
    await expect(service.mute(rows[0].id, 0)).rejects.toThrow(/between 1 and/);
    await expect(service.mute(rows[0].id, 90 * 24 * 60)).rejects.toThrow(/between 1 and/);
    await expect(service.mute(999, 60)).rejects.toThrow(/No alert with id/);

    await service.resolve(input.fingerprint);
    await expect(service.mute(rows[0].id, 60)).rejects.toThrow(/already resolved/);
  });
});

describe('AlertsService.resolve', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 8, 6, 9, 0, 0));
  });

  it('sends a recovery notice only for an alert that was actually announced', async () => {
    const { service, rows, sent } = makeService();

    await service.raise(input);
    await service.resolve(input.fingerprint, 'renewed');

    expect(rows[0].resolvedAt).not.toBeNull();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({
      severity: 'info',
      title: `Resolved: ${input.title}`,
      message: 'renewed',
    });
  });

  it('stays quiet on resolve when the alert never got delivered', async () => {
    const { service, sent } = makeService({ fail: true });

    await service.raise(input);
    await service.resolve(input.fingerprint);

    expect(sent).toHaveLength(0);
  });

  it('honours notifyRecovery: false', async () => {
    const { service, sent } = makeService({ notifyRecovery: false });

    await service.raise(input);
    await service.resolve(input.fingerprint);

    expect(sent).toHaveLength(1);
  });

  it('is a no-op for a fingerprint with nothing open', async () => {
    const { service, sent } = makeService();

    await service.resolve('ssl:nothing:expiry');

    expect(sent).toHaveLength(0);
  });

  it('opens a fresh incident when the condition fires again after resolving', async () => {
    const { service, rows, sent } = makeService();

    await service.raise(input);
    await service.resolve(input.fingerprint);
    await service.raise(input);

    expect(rows).toHaveLength(2);
    expect(sent).toHaveLength(3);
  });
});

describe('AlertsService.resolveForRemovedTargets', () => {
  it('closes open alerts on targets that are gone, with a "no longer tracked" notice', async () => {
    const { service, rows, sent } = makeService();

    await service.raise(input);
    await service.raise({ ...input, targetKey: 'gone:443', fingerprint: 'ssl:gone:443:expiry' });
    await service.raise({
      ...input,
      kind: 'traffic',
      targetKey: 'gone',
      fingerprint: 'traffic:gone:rpm',
    });

    await service.resolveForRemovedTargets('ssl', [input.targetKey]);

    const open = rows.filter((row) => row.resolvedAt === null).map((row) => row.fingerprint);
    expect(open).toEqual([input.fingerprint, 'traffic:gone:rpm']);
    expect(sent.at(-1)).toMatchObject({ severity: 'info', message: 'No longer tracked.' });
  });
});

describe('AlertsService.resolveOthers', () => {
  it('resolves every open alert on the target except the ones still active', async () => {
    const { service, rows } = makeService();

    await service.raise({ ...input, fingerprint: 'ssl:api.example.com:443:expiry' });
    await service.raise({ ...input, fingerprint: 'ssl:api.example.com:443:untrusted', state: 'x' });
    await service.raise({ ...input, targetKey: 'other:443', fingerprint: 'ssl:other:443:expiry' });

    await service.resolveOthers('ssl', 'api.example.com:443', ['ssl:api.example.com:443:expiry']);

    const open = rows.filter((row) => row.resolvedAt === null).map((row) => row.fingerprint);
    expect(open).toEqual(['ssl:api.example.com:443:expiry', 'ssl:other:443:expiry']);
  });
});

describe('AlertsService.dismiss / clearResolved', () => {
  it('removes a resolved alert and refuses an active one', async () => {
    const { service, rows } = makeService();

    await service.raise(input);
    await service.raise({ ...input, targetKey: 'other:443', fingerprint: 'ssl:other:443:expiry' });
    await service.resolve('ssl:other:443:expiry');
    const [active, resolved] = rows;

    // Deleting the open row would make the next poll raise it again as a brand-new incident.
    await expect(service.dismiss(active.id)).rejects.toThrow(/still active/);
    await expect(service.dismiss(999)).rejects.toThrow(/No alert/);

    await service.dismiss(resolved.id);
    expect(rows.map((row) => row.id)).toEqual([active.id]);
  });

  it('clears every resolved alert and leaves the active ones', async () => {
    const { service, rows } = makeService();

    await service.raise(input);
    await service.raise({ ...input, targetKey: 'a:443', fingerprint: 'ssl:a:443:expiry' });
    await service.raise({ ...input, targetKey: 'b:443', fingerprint: 'ssl:b:443:expiry' });
    await service.resolve('ssl:a:443:expiry');
    await service.resolve('ssl:b:443:expiry');

    expect(await service.clearResolved()).toEqual({ removed: 2 });
    expect(rows.map((row) => row.fingerprint)).toEqual([input.fingerprint]);
  });
});

describe('AlertsService delivery, for channels that offer buttons', () => {
  it('names the stored alert, and marks a disappeared container as forgettable', async () => {
    const { service, sent } = makeService();

    await service.raise(input);
    await service.raise({
      kind: 'container',
      targetKey: 'TK/shop-api',
      severity: 'critical',
      title: 'Container TK/shop-api has disappeared',
      message: 'gone',
      fingerprint: 'container:TK/shop-api:missing',
      state: 'missing',
    });
    await service.resolve(input.fingerprint);

    expect(sent.map((n) => [n.alertId, n.forgettable])).toEqual([
      [1, false],
      [2, true],
      // A recovery notice has nothing left to act on.
      [undefined, undefined],
    ]);
  });
});

describe('AlertsService delivery, for a channel that keeps a thread per incident', () => {
  it.each(['normal', 'muted', 'disabled'])(
    'attempts deletion once after resolution with %s recovery',
    async (mode) => {
      const { service, rows } = makeService({ notifyRecovery: mode !== 'disabled' });
      const events: string[] = [];
      const send = async (notice: Notification) => {
        events.push(notice.severity);
        return { threadId: 'thread-1' };
      };
      const deleteThread = async (id: string) => {
        events.push(`delete ${id}`);
        throw new Error('missing permission');
      };
      (service as unknown as { notifiers: unknown[] }).notifiers = [
        { name: 'fake', send, deleteThread },
      ];

      await service.raise(input);
      if (mode === 'muted') await service.mute(rows[0].id, 60);
      await service.resolve(input.fingerprint);
      await service.resolve(input.fingerprint);
      expect(rows[0].resolvedAt).not.toBeNull();
      expect(events).toEqual([
        'warning',
        ...(mode === 'normal' ? ['info'] : []),
        'delete thread-1',
      ]);
    },
  );

  it('retains the thread when only the other channel delivered a repeat', async () => {
    const { service, rows } = makeService();
    const bot = vi
      .fn()
      .mockResolvedValueOnce({ threadId: 'thread-1' })
      .mockRejectedValueOnce(new Error('down'));
    (service as unknown as { notifiers: unknown[] }).notifiers = [
      { name: 'discord', send: bot },
      { name: 'slack', send: async () => {} },
    ];
    await service.raise(input);
    await service.raise({ ...input, state: 'd7' });
    expect(rows[0].threadId).toBe('thread-1');
  });

  it('passes the original thread id to the notifier for repeats and recovery', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 10, 13, 9, 0, 0));
    const { service, rows } = makeService();
    const sent: Notification[] = [];
    const send = vi.fn(async (notification: Notification) => {
      sent.push(notification);
      return { threadId: notification.threadId ?? 'thread-1' };
    });
    (service as unknown as { notifiers: unknown[] }).notifiers = [{ name: 'fake', send }];
    const outage = { ...input, severity: 'critical' as const };

    await service.raise(outage);
    vi.advanceTimersByTime(30 * 60_000);
    await service.raise(outage);
    await service.resolve(outage.fingerprint);

    expect(rows[0].threadId).toBe('thread-1');
    expect(sent.map((n) => n.threadId)).toEqual([undefined, 'thread-1', 'thread-1']);
    vi.useRealTimers();
  });
});
