import { SEVERITY_STYLE, type Notification, type Notifier } from '../alert.types.js';
import { postJson } from './http.js';

const HEADER_LIMIT = 150;

export class SlackNotifier implements Notifier {
  readonly name = 'slack';

  constructor(private readonly webhookUrl: string) {}

  async send(notification: Notification): Promise<void> {
    const style = SEVERITY_STYLE[notification.severity];
    const header = `${style.emoji} ${notification.title}`;

    await postJson(this.webhookUrl, {
      text: `${style.emoji} [${style.label}] ${notification.title}`,
      attachments: [
        {
          color: style.hex,
          blocks: [
            {
              type: 'header',
              text: { type: 'plain_text', text: header.slice(0, HEADER_LIMIT), emoji: true },
            },
            {
              type: 'section',
              text: { type: 'mrkdwn', text: notification.message.slice(0, 3000) },
            },
            {
              type: 'context',
              elements: [
                {
                  type: 'mrkdwn',
                  text: `watchcat · ${notification.kind} · \`${notification.targetKey}\` · <!date^${Math.floor(
                    notification.at.getTime() / 1000,
                  )}^{date_short_pretty} {time}|${notification.at.toISOString()}>`,
                },
              ],
            },
          ],
        },
      ],
    });
  }
}
