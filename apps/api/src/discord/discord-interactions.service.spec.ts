import { ConflictException } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AlertsService } from '../alerts/alerts.service.js';
import type { WatchcatConfigService } from '../config/config.service.js';
import type { DockerService } from '../docker/docker.service.js';
import type { FailoverService } from '../failover/failover.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { DiscordInteractionsService } from './discord-interactions.service.js';

const OWNER = '111111111111111111';
const STRANGER = '222222222222222222';

interface StoredAlert {
  id: number;
  kind: string;
  state: string | null;
  targetKey: string;
  title: string;
  resolvedAt: Date | null;
}

function harness(stored: StoredAlert[] = []) {
  const config = {
    alerts: {
      discordBot: { token: 't', channelId: '333333333333333333', allowedUserIds: [OWNER] },
    },
  } as unknown as WatchcatConfigService;
  const prisma = {
    alert: {
      findUnique: vi.fn(
        async ({ where }: { where: { id: number } }) =>
          stored.find((a) => a.id === where.id) ?? null,
      ),
    },
  } as unknown as PrismaService;
  const mute = vi.fn(async (id: number, _minutes: number) => ({
    id,
    title: 'Cannot reach the watchcat agent on TK',
    mutedUntil: new Date('2026-10-06T08:00:00Z'),
  }));
  const alerts = { mute } as unknown as AlertsService;
  const forgetTarget = vi.fn(async (_key: string) => true);
  const docker = { forgetTarget } as unknown as DockerService;
  const switchToDr = vi.fn(async (record: string) => `switched ${record}`);
  const failBack = vi.fn(async (record: string) => `failed back ${record}`);
  const failover = { switchToDr, failBack } as unknown as FailoverService;

  const service = new DiscordInteractionsService(config, prisma, alerts, docker, failover);
  return { service, mute, forgetTarget, switchToDr, failBack };
}

function press(customId: string, userId = OWNER) {
  return {
    id: 'i1',
    token: 'tok',
    type: 3,
    data: { custom_id: customId },
    member: { user: { id: userId } },
  };
}

describe('DiscordInteractionsService', () => {
  const replies: {
    url: string;
    body: { type: number; data: { content: string; flags: number } };
  }[] = [];

  beforeEach(() => {
    replies.length = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: { body: string }) => {
        replies.push({ url, body: JSON.parse(init.body) });
        return new Response(null, { status: 204 });
      }),
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('mutes for the minutes on the button and answers only the presser', async () => {
    const { service, mute } = harness();
    await service.handle(press('mute:41:480'));

    expect(mute).toHaveBeenCalledWith(41, 480);
    expect(replies[0].url).toBe('https://discord.com/api/v10/interactions/i1/tok/callback');
    expect(replies[0].body).toMatchObject({ type: 4, data: { flags: 64 } });
    expect(replies[0].body.data.content).toMatch(/^Muted \*\*Cannot reach.*<t:\d+:f>/);
  });

  it('refuses someone not on allowedUserIds, and changes nothing', async () => {
    const { service, mute, forgetTarget } = harness();
    await service.handle(press('mute:41:60', STRANGER));
    await service.handle(press('forget:39', STRANGER));

    expect(mute).not.toHaveBeenCalled();
    expect(forgetTarget).not.toHaveBeenCalled();
    expect(replies.map((r) => r.body.data.content)).toEqual([
      expect.stringMatching(/allowedUserIds/),
      expect.stringMatching(/allowedUserIds/),
    ]);
  });

  it('forgets a container that has disappeared', async () => {
    const { service, forgetTarget } = harness([
      {
        id: 39,
        kind: 'container',
        state: 'missing',
        targetKey: 'TK/shop-api',
        title: '',
        resolvedAt: null,
      },
    ]);
    await service.handle(press('forget:39'));

    expect(forgetTarget).toHaveBeenCalledWith('TK/shop-api');
    expect(replies[0].body.data.content).toMatch(/Forgot \*\*TK\/shop-api\*\*/);
  });

  it('will not forget from a button on anything but a missing container, or twice', async () => {
    const { service, forgetTarget } = harness([
      {
        id: 40,
        kind: 'container',
        state: 'unhealthy',
        targetKey: 'TK/web',
        title: '',
        resolvedAt: null,
      },
      {
        id: 41,
        kind: 'container',
        state: 'missing',
        targetKey: 'TK/old',
        title: '',
        resolvedAt: new Date(),
      },
    ]);
    await service.handle(press('forget:40'));
    await service.handle(press('forget:41'));
    await service.handle(press('forget:999'));

    expect(forgetTarget).not.toHaveBeenCalled();
    expect(replies.map((r) => r.body.data.content)).toEqual([
      expect.stringMatching(/Only a container that has disappeared/),
      expect.stringMatching(/already resolved/),
      expect.stringMatching(/no longer exists/),
    ]);
  });

  it('passes on what the service said when it refused', async () => {
    const { service, mute } = harness();
    mute.mockRejectedValueOnce(
      new ConflictException('This alert is already resolved — there is nothing to mute.'),
    );
    await service.handle(press('mute:41:60'));

    expect(replies[0].body.data.content).toBe(
      'This alert is already resolved — there is nothing to mute.',
    );
  });

  it('moves the record only from the failover alert the button belongs to', async () => {
    const failover = (id: number, state: string, resolvedAt: Date | null = null) => ({
      id,
      kind: 'failover',
      state,
      targetKey: 'blog.example.net',
      title: 'blog',
      resolvedAt,
    });
    const { service, switchToDr, failBack } = harness([
      failover(50, 'suggested'),
      failover(51, 'dr'),
      failover(52, 'suggested', new Date()),
    ]);
    await service.handle(press('switch:50'));
    await service.handle(press('failBack:51'));
    // Crossed over: the Fail back id on a suggestion, and a switch on the DR alert.
    await service.handle(press('failBack:50'));
    await service.handle(press('switch:51'));
    await service.handle(press('switch:52'));

    expect(switchToDr).toHaveBeenCalledTimes(1);
    expect(switchToDr).toHaveBeenCalledWith('blog.example.net');
    expect(failBack).toHaveBeenCalledTimes(1);
    expect(replies.map((r) => r.body.data.content)).toEqual([
      'switched blog.example.net',
      'failed back blog.example.net',
      expect.stringMatching(/does not belong/),
      expect.stringMatching(/does not belong/),
      expect.stringMatching(/already resolved/),
    ]);
  });

  it('answers a button it did not make without acting', async () => {
    const { service, mute } = harness();
    await service.handle(press('something-else'));
    expect(mute).not.toHaveBeenCalled();
    expect(replies[0].body.data.content).toMatch(/not one watchcat knows/);
  });
});
