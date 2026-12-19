import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Notification } from '../alert.types.js';
import { DiscordBotNotifier } from './discord-bot.notifier.js';

const base: Notification = {
  severity: 'critical',
  title: 'Container TK/shop-api has disappeared',
  message: 'gone',
  targetKey: 'TK/shop-api',
  kind: 'container',
  at: new Date('2026-10-05T06:16:55Z'),
};

async function post(notification: Notification) {
  const calls: { url: string; init: { headers: Record<string, string>; body: string } }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: { headers: Record<string, string>; body: string }) => {
      calls.push({ url, init });
      return new Response('{}', { status: 200 });
    }),
  );
  await new DiscordBotNotifier('bot-token', '333333333333333333').send(notification);
  const [call] = calls;
  return { ...call, body: JSON.parse(call.init.body) };
}

function labels(body: { components: { components: { label: string }[] }[] }) {
  return body.components.flatMap((row) => row.components.map((button) => button.label));
}

describe('DiscordBotNotifier', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('posts to the channel as the bot', async () => {
    const { url, init, body } = await post({ ...base, alertId: 39 });
    expect(url).toBe('https://discord.com/api/v10/channels/333333333333333333/messages');
    expect(init.headers.authorization).toBe('Bot bot-token');
    expect(body.embeds[0].title).toBe('🔴 Container TK/shop-api has disappeared');
  });

  it('offers the mutes on an alert, and Forget only on a disappeared container', async () => {
    expect(labels((await post({ ...base, alertId: 39 })).body)).toEqual([
      'Mute 1h',
      'Mute 8h',
      'Mute 24h',
    ]);
    const missing = await post({ ...base, alertId: 39, forgettable: true });
    expect(labels(missing.body)).toEqual(['Mute 1h', 'Mute 8h', 'Mute 24h', 'Forget']);
    expect(missing.body.components[0].components[3].custom_id).toBe('forget:39');
  });

  it('puts no buttons on a recovery notice or a test message', async () => {
    expect((await post({ ...base, severity: 'info' })).body.components).toEqual([]);
  });
});

describe('DiscordBotNotifier threads', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** Records every call; a url containing a key of `fail` answers that status instead. */
  function stub(fail: Record<string, number> = {}) {
    const calls: { url: string; method: string; body: Record<string, unknown> }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: { method: string; body: string }) => {
        calls.push({ url, method: init.method, body: JSON.parse(init.body) });
        const hit = Object.keys(fail).find((part) => url.includes(part));
        if (hit) return new Response('{"message":"Unknown Channel"}', { status: fail[hit] });
        return new Response(
          JSON.stringify({ id: url.endsWith('/threads') ? 'thread-1' : 'msg-1' }),
        );
      }),
    );
    return calls;
  }

  const notifier = () =>
    new DiscordBotNotifier('bot-token', '333333333333333333', ['111111111111111111']);
  const CHANNEL = 'https://discord.com/api/v10/channels/333333333333333333/messages';

  it('opens a thread on the first notice of an incident, without mentioning anyone there', async () => {
    const calls = stub();

    const delivery = await notifier().send({ ...base, alertId: 39 });

    expect(delivery).toEqual({ threadId: 'thread-1' });
    expect(calls.map((c) => c.url)).toEqual([CHANNEL, `${CHANNEL}/msg-1/threads`]);
    expect(calls[0].body.content).toBeUndefined();
    expect(calls[1].body.name).toBe(base.title);
    expect(calls[1].body.auto_archive_duration).toBe(60);
  });

  const thread = {
    id: '222222222222222222',
    parent_id: '333333333333333333',
    owner_id: '444444444444444444',
    type: 11,
  };
  const threadUrl = `https://discord.com/api/v10/channels/${thread.id}`;

  function deletionStub(metadata = thread, status = 200) {
    const request = vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith('/users/@me')) return Response.json({ id: thread.owner_id });
      if (init.method === 'GET') return Response.json(metadata, { status });
      return Response.json({});
    });
    vi.stubGlobal('fetch', request);
    return request;
  }

  it('only deletes the bot’s thread after checking its channel and owner', async () => {
    const request = deletionStub();
    await notifier().deleteThread(thread.id);
    expect(request.mock.calls.map(([url, init]) => [init.method, url])).toEqual([
      ['GET', threadUrl],
      ['GET', 'https://discord.com/api/v10/users/@me'],
      ['DELETE', threadUrl],
    ]);
    expect(request.mock.calls[2][1].body).toBeUndefined();
  });

  it.each([{ type: 0 }, { parent_id: 'other' }, { owner_id: 'other' }, { id: 'other' }])(
    'refuses a mismatched deletion target %o',
    async (change) => {
      const request = deletionStub({ ...thread, ...change });
      await expect(notifier().deleteThread(thread.id)).rejects.toThrow();
      expect(request.mock.calls.some(([, init]) => init.method === 'DELETE')).toBe(false);
    },
  );

  it('skips an already deleted thread and reports permission failures', async () => {
    const missing = deletionStub(thread, 404);
    await notifier().deleteThread(thread.id);
    expect(missing).toHaveBeenCalledTimes(1);
    const denied = deletionStub(thread, 403);
    await expect(notifier().deleteThread(thread.id)).rejects.toThrow(/403/);
    expect(denied).toHaveBeenCalledTimes(1);
  });

  it.each([403, 429])('delivers in the channel without forking a thread on %i', async (status) => {
    const calls = stub({ 'channels/thread-1/': status });
    const delivery = await notifier().send({ ...base, alertId: 39, threadId: 'thread-1' });
    expect(delivery.threadId).toBe('thread-1');
    expect(calls.map((c) => c.url)).toEqual([
      'https://discord.com/api/v10/channels/thread-1/messages',
      CHANNEL,
    ]);
  });

  it('posts repeats into the thread, mentioning the people who can act on them', async () => {
    const calls = stub();

    const delivery = await notifier().send({ ...base, alertId: 39, threadId: 'thread-1' });

    expect(delivery).toEqual({ threadId: 'thread-1' });
    expect(calls.map((c) => c.url)).toEqual([
      'https://discord.com/api/v10/channels/thread-1/messages',
    ]);
    // Nobody is a member of a thread the bot started; only a mention reaches them in it.
    expect(calls[0].body.content).toBe('<@111111111111111111>');
    expect(calls[0].body.allowed_mentions).toEqual({ users: ['111111111111111111'] });
  });

  it('keeps recovery visible in the parent channel after thread deletion', async () => {
    const calls = stub();
    await notifier().send({ ...base, severity: 'info', threadId: 'thread-1' });
    expect(calls.map((c) => c.url)).toEqual([CHANNEL]);
    expect(calls[0].body.content).toBe('<@111111111111111111>');
    expect(calls[0].body.components).toEqual([]);

    const loose = stub();
    expect(await notifier().send({ ...base, severity: 'info' })).toEqual({});
    expect(loose.map((c) => c.url)).toEqual([CHANNEL]);
  });

  it('starts over in the channel when the thread is gone', async () => {
    const calls = stub({ 'channels/deleted/': 404 });

    const delivery = await notifier().send({ ...base, alertId: 39, threadId: 'deleted' });

    expect(delivery).toEqual({ threadId: 'thread-1' });
    expect(calls.map((c) => c.url)).toEqual([
      'https://discord.com/api/v10/channels/deleted/messages',
      CHANNEL,
      `${CHANNEL}/msg-1/threads`,
    ]);
  });

  it('still delivers, as a channel message, when the bot may not create threads', async () => {
    stub({ '/threads': 403 });

    await expect(notifier().send({ ...base, alertId: 39 })).resolves.toEqual({});
  });
});
