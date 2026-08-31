import { SEVERITY_STYLE, type Notification, type Notifier } from '../alert.types.js';
import { postJson } from './http.js';

const TITLE_LIMIT = 256;
const DESCRIPTION_LIMIT = 4096;

export class DiscordNotifier implements Notifier {
  readonly name = 'discord';

  constructor(private readonly webhookUrl: string) {}

  async send(notification: Notification): Promise<void> {
    const style = SEVERITY_STYLE[notification.severity];

    await postJson(this.webhookUrl, {
      username: 'watchcat',
      embeds: [
        {
          title: `${style.emoji} ${notification.title}`.slice(0, TITLE_LIMIT),
          description: notification.message.slice(0, DESCRIPTION_LIMIT),
          color: style.decimal,
          timestamp: notification.at.toISOString(),
          footer: { text: `watchcat · ${notification.kind} · ${notification.targetKey}` },
        },
      ],
    });
  }
}
