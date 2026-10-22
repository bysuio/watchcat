import { SEVERITY_STYLE, type Notification, type Notifier } from '../alert.types.js';
import { postJson } from './http.js';

const TITLE_LIMIT = 256;
const DESCRIPTION_LIMIT = 4096;

/** The embed both Discord channels post — the webhook and the bot say the same thing. */
export function discordEmbed(notification: Notification) {
  const style = SEVERITY_STYLE[notification.severity];
  return {
    title: `${style.emoji} ${notification.title}`.slice(0, TITLE_LIMIT),
    description: notification.message.slice(0, DESCRIPTION_LIMIT),
    color: style.decimal,
    timestamp: notification.at.toISOString(),
    footer: { text: `watchcat · ${notification.kind} · ${notification.targetKey}` },
  };
}

export class DiscordNotifier implements Notifier {
  readonly name = 'discord';

  constructor(private readonly webhookUrl: string) {}

  async send(notification: Notification): Promise<void> {
    await postJson(this.webhookUrl, {
      username: 'watchcat',
      embeds: [discordEmbed(notification)],
    });
  }
}
