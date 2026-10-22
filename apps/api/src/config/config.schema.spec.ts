import { describe, expect, it } from 'vitest';
import { alertsSchema } from './config.schema.js';

const bot = {
  token: 'bot-token',
  channelId: '1300000000000000001',
  allowedUserIds: ['1200000000000000002'],
};

describe('alerts.discordBot', () => {
  it('accepts a bot with quoted ids', () => {
    expect(alertsSchema.parse({ discordBot: bot }).discordBot).toEqual(bot);
  });

  it('refuses an id written as a bare YAML number, which has already lost digits', () => {
    const result = alertsSchema.safeParse({
      discordBot: { ...bot, channelId: 1300000000000000000 },
    });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0].message).toMatch(/quoted string/);
  });

  it('refuses an empty allowedUserIds', () => {
    expect(alertsSchema.safeParse({ discordBot: { ...bot, allowedUserIds: [] } }).success).toBe(
      false,
    );
  });

  it('refuses a webhook and a bot together, which would post every alert twice', () => {
    const result = alertsSchema.safeParse({
      discord: { webhookUrl: 'https://discord.com/api/webhooks/1/x' },
      discordBot: bot,
    });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0].message).toMatch(/not both/);
  });
});
