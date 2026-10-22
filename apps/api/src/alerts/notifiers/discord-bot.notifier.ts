import { encodeAction, MUTE_CHOICES } from '../../discord/actions.js';
import type { Notification, Notifier } from '../alert.types.js';
import { discordEmbed } from './discord.notifier.js';
import { postJson } from './http.js';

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

/**
 * Posts alerts as the bot rather than through a webhook, which is what allows buttons: Discord
 * attaches interactive components only to messages an application sent.
 */
export class DiscordBotNotifier implements Notifier {
  readonly name = 'discord';

  constructor(
    private readonly token: string,
    private readonly channelId: string,
  ) {}

  async send(notification: Notification): Promise<void> {
    await postJson(
      `${DISCORD_API}/channels/${this.channelId}/messages`,
      { embeds: [discordEmbed(notification)], components: alertButtons(notification) },
      8_000,
      { authorization: `Bot ${this.token}` },
    );
  }
}
