import {
  HttpException,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { AlertsService } from '../alerts/alerts.service.js';
import { DISCORD_API } from '../alerts/notifiers/discord-bot.notifier.js';
import { postJson } from '../alerts/notifiers/http.js';
import { WatchcatConfigService } from '../config/config.service.js';
import { DockerService } from '../docker/docker.service.js';
import { FailoverService } from '../failover/failover.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { decodeAction, type AlertAction } from './actions.js';
import { DiscordGateway, type GatewaySocket } from './gateway.js';

/** The fields of a button press this reads. Discord sends a great deal more. */
interface Interaction {
  id: string;
  token: string;
  type: number;
  data?: { custom_id?: string };
  /** Present in a server channel. */
  member?: { user?: { id: string } };
  /** Present in a DM. */
  user?: { id: string };
}

const MESSAGE_COMPONENT = 3;
const CHANNEL_MESSAGE_WITH_SOURCE = 4;
/** Only the person who pressed sees the reply, so the channel stays a list of alerts. */
const EPHEMERAL = 64;

/**
 * Turns the buttons under a Discord alert into the same mute and forget the dashboard offers.
 *
 * Only runs when `alerts.discordBot` is configured. Every press is checked against
 * `allowedUserIds` before anything happens, and the alert it names is re-read: the button only
 * carries an id, so a stale button on a resolved alert gets told so instead of acting.
 */
@Injectable()
export class DiscordInteractionsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DiscordInteractionsService.name);
  private gateway: DiscordGateway | null = null;

  /** Overridable so a test can hand the gateway a fake socket. */
  socketFactory: ((url: string) => GatewaySocket) | undefined;

  constructor(
    private readonly config: WatchcatConfigService,
    private readonly prisma: PrismaService,
    private readonly alerts: AlertsService,
    private readonly docker: DockerService,
    private readonly failover: FailoverService,
  ) {}

  onModuleInit(): void {
    const bot = this.config.alerts.discordBot;
    if (!bot) return;
    this.gateway = new DiscordGateway(
      bot.token,
      (interaction) => void this.handle(interaction as Interaction),
      this.logger,
      this.socketFactory,
    );
    this.gateway.start();
  }

  onModuleDestroy(): void {
    this.gateway?.stop();
  }

  /** Answers one press. Never rejects: it runs detached from the gateway's message handler. */
  async handle(interaction: Interaction): Promise<void> {
    if (interaction.type !== MESSAGE_COMPONENT) return;

    let reply: string;
    try {
      reply = await this.act(interaction);
    } catch (error) {
      // The service methods throw HTTP exceptions whose messages are written for a person
      // ("already resolved — there is nothing to mute"), so they go back as they are.
      if (error instanceof HttpException) {
        reply = error.message;
      } else {
        this.logger.error(`Discord button failed: ${String(error)}`);
        reply = 'Something went wrong on the watchcat side. The dashboard can still do this.';
      }
    }

    try {
      await postJson(
        `${DISCORD_API}/interactions/${interaction.id}/${interaction.token}/callback`,
        {
          type: CHANNEL_MESSAGE_WITH_SOURCE,
          data: { content: reply, flags: EPHEMERAL },
        },
      );
    } catch (error) {
      this.logger.error(`Could not answer a Discord button press: ${String(error)}`);
    }
  }

  private async act(interaction: Interaction): Promise<string> {
    const userId = interaction.member?.user?.id ?? interaction.user?.id;
    const allowed = this.config.alerts.discordBot?.allowedUserIds ?? [];
    if (!userId || !allowed.includes(userId)) {
      this.logger.warn(`Ignored a Discord button press from user ${userId ?? 'unknown'}.`);
      return 'You are not on this watchcat’s `allowedUserIds`, so nothing was changed.';
    }

    const action = decodeAction(interaction.data?.custom_id ?? '');
    if (!action) return 'This button is not one watchcat knows. Nothing was changed.';

    if (action.kind === 'mute') return this.mute(action);
    if (action.kind === 'forget') return this.forget(action);
    return this.moveRecord(action.kind, action.alertId);
  }

  /** Both failover buttons. The alert is re-read: a press on a stale one must not move DNS. */
  private async moveRecord(kind: 'switch' | 'failBack', alertId: number): Promise<string> {
    const alert = await this.prisma.alert.findUnique({ where: { id: alertId } });
    if (!alert) return 'That alert no longer exists. Nothing was changed.';
    const expected = kind === 'switch' ? 'suggested' : 'dr';
    if (alert.kind !== 'failover' || alert.state !== expected) {
      return 'This button does not belong to that alert. Nothing was changed.';
    }
    if (alert.resolvedAt !== null) {
      return `**${alert.title}** is already resolved. Nothing was changed.`;
    }
    return kind === 'switch'
      ? this.failover.switchToDr(alert.targetKey)
      : this.failover.failBack(alert.targetKey);
  }

  private async mute(action: Extract<AlertAction, { kind: 'mute' }>): Promise<string> {
    const alert = await this.alerts.mute(action.alertId, action.minutes);
    const until = Math.floor((alert.mutedUntil?.getTime() ?? Date.now()) / 1_000);
    // <t:…:f> renders in the reader's own time zone.
    return `Muted **${alert.title}** until <t:${until}:f>. The check keeps running.`;
  }

  private async forget(action: { alertId: number }): Promise<string> {
    const alert = await this.prisma.alert.findUnique({ where: { id: action.alertId } });
    if (!alert) return 'That alert no longer exists. Nothing was changed.';
    if (alert.kind !== 'container' || alert.state !== 'missing') {
      return 'Only a container that has disappeared can be forgotten. Nothing was changed.';
    }
    if (alert.resolvedAt !== null) {
      return `**${alert.targetKey}** is already resolved. Nothing was changed.`;
    }
    if (!(await this.docker.forgetTarget(alert.targetKey))) {
      return `**${alert.targetKey}** is not on a configured host any more. Nothing was changed.`;
    }
    return `Forgot **${alert.targetKey}**. It is no longer tracked.`;
  }
}
