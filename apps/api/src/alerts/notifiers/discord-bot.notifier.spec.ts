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
