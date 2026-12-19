import { Logger } from '@nestjs/common';
import { encodeAction, MUTE_CHOICES } from '../../discord/actions.js';
import type { Delivery, Notification, Notifier } from '../alert.types.js';
import { discordEmbed } from './discord.notifier.js';
import { postJson, sendJson, WebhookError } from './http.js';

export const DISCORD_API = 'https://discord.com/api/v10';

/** Discord's component numbers: an action row holds buttons; style 2 is grey, 3 green, 4 red. */
const ACTION_ROW = 1;
const BUTTON = 2;
const SECONDARY = 2;
const SUCCESS = 3;
const DANGER = 4;

interface Button {
  type: number;
  style: number;
  label: string;
  custom_id: string;
}

/** The buttons under one alert, or none when there is no stored alert to act on. */
export function alertButtons(notification: Notification) {
  const { alertId } = notification;
  if (alertId === undefined) return [];

  const buttons: Button[] = MUTE_CHOICES.map(({ minutes, label }) => ({
    type: BUTTON,
    style: SECONDARY,
    label,
    custom_id: encodeAction({ kind: 'mute', alertId, minutes }),
  }));
  if (notification.forgettable) {
    buttons.push({
      type: BUTTON,
      style: DANGER,
      label: 'Forget',
      custom_id: encodeAction({ kind: 'forget', alertId }),
    });
  }
  if (notification.failover === 'switch') {
    buttons.push({
      type: BUTTON,
      style: DANGER,
      label: 'Switch to DR',
      custom_id: encodeAction({ kind: 'switch', alertId }),
    });
  } else if (notification.failover === 'failBack') {
    buttons.push({
      type: BUTTON,
      style: SUCCESS,
      label: 'Fail back',
      custom_id: encodeAction({ kind: 'failBack', alertId }),
    });
  }
  return [{ type: ACTION_ROW, components: buttons }];
}

/** Discord's limit on a thread name. */
const THREAD_NAME_MAX = 100;
/** Minutes without a message before Discord archives a thread. A post into it reopens it. */
const THREAD_ARCHIVE_MINUTES = 60;
const ANNOUNCEMENT_THREAD = 10;
const PUBLIC_THREAD = 11;

/**
 * Posts alerts as the bot rather than through a webhook, which is what allows buttons: Discord
 * attaches interactive components only to messages an application sent.
 *
 * The first notice opens a thread for repeats and escalations. Recovery goes to the
 * parent channel so it remains visible after the incident thread is deleted.
 */
export class DiscordBotNotifier implements Notifier {
  readonly name = 'discord';
  private readonly logger = new Logger(DiscordBotNotifier.name);
  private botId?: string;

  constructor(
    private readonly token: string,
    private readonly channelId: string,
    private readonly mentionUserIds: string[] = [],
  ) {}

  async send(notification: Notification): Promise<Delivery> {
    if (notification.alertId === undefined) {
      // Preserve the mention on recovery. A test message never has a thread.
      await this.post(this.channelId, notification, Boolean(notification.threadId));
      return {};
    }

    if (notification.threadId) {
      try {
        await this.post(notification.threadId, notification, true);
        return { threadId: notification.threadId };
      } catch (error) {
        this.logger.warn(
          `Could not post to thread ${notification.threadId}, back to the channel: ${String(error)}`,
        );
        // Only replace a missing thread. A permission failure or timeout can affect every
        // thread in the channel, so opening another one on each repeat just multiplies them.
        if (!(error instanceof WebhookError && error.status === 404)) {
          await this.post(this.channelId, notification, false);
          return { threadId: notification.threadId };
        }
      }
    }

    const message = await this.post(this.channelId, notification, false);
    try {
      return { threadId: await this.openThread(message.id, notification.title) };
    } catch (error) {
      // Most likely the bot lacks Create Public Threads. The notice itself went out, and the
      // repeats still do — as channel messages, the way they did before threads.
      this.logger.warn(
        `Could not open a thread for alert ${notification.alertId}: ${String(error)}`,
      );
      return {};
    }
  }

  async deleteThread(threadId: string): Promise<void> {
    // Discord uses the same DELETE endpoint for an entire channel and a single thread.
    if (!/^\d{17,20}$/.test(threadId) || threadId === this.channelId) {
      throw new Error('Invalid incident thread id');
    }
    const url = `${DISCORD_API}/channels/${threadId}`;
    const headers = { authorization: `Bot ${this.token}` };
    try {
      const response = await sendJson('GET', url, undefined, 8_000, headers);
      const thread = (await response.json()) as {
        id: string;
        type: number;
        parent_id: string;
        owner_id: string;
      };
      if (
        thread.id !== threadId ||
        thread.parent_id !== this.channelId ||
        (thread.type !== PUBLIC_THREAD && thread.type !== ANNOUNCEMENT_THREAD)
      ) {
        throw new Error('Expected an incident thread in the configured channel');
      }
      if (!this.botId) {
        const me = await sendJson('GET', `${DISCORD_API}/users/@me`, undefined, 8_000, headers);
        this.botId = ((await me.json()) as { id: string }).id;
      }
      if (!this.botId || thread.owner_id !== this.botId) {
        throw new Error('Thread was not created by this bot');
      }
      await sendJson('DELETE', url, undefined, 8_000, headers);
    } catch (error) {
      if (error instanceof WebhookError && error.status === 404) return;
      throw error;
    }
  }

  private async post(
    channelId: string,
    notification: Notification,
    mention: boolean,
  ): Promise<{ id: string }> {
    const ids = mention ? this.mentionUserIds : [];
    const response = await postJson(
      `${DISCORD_API}/channels/${channelId}/messages`,
      {
        ...(ids.length > 0 && {
          content: ids.map((id) => `<@${id}>`).join(' '),
          allowed_mentions: { users: ids },
        }),
        embeds: [discordEmbed(notification)],
        components: alertButtons(notification),
      },
      8_000,
      { authorization: `Bot ${this.token}` },
    );
    return (await response.json()) as { id: string };
  }

  private async openThread(messageId: string, title: string): Promise<string> {
    const response = await postJson(
      `${DISCORD_API}/channels/${this.channelId}/messages/${messageId}/threads`,
      { name: title.slice(0, THREAD_NAME_MAX), auto_archive_duration: THREAD_ARCHIVE_MINUTES },
      8_000,
      { authorization: `Bot ${this.token}` },
    );
    return ((await response.json()) as { id: string }).id;
  }
}
