import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import type { Alert, Prisma } from '../generated/prisma/client.js';
import { WatchcatConfigService } from '../config/config.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { AlertInput, AlertSeverity, Delivery, Notification, Notifier } from './alert.types.js';
import { DiscordBotNotifier } from './notifiers/discord-bot.notifier.js';
import { DiscordNotifier } from './notifiers/discord.notifier.js';
import { SlackNotifier } from './notifiers/slack.notifier.js';

/** Longest a mute may run: a month. Beyond that, the condition belongs in the config, not here. */
export const MAX_MUTE_MINUTES = 30 * 24 * 60;

/**
 * How early a repeat may go out. `notifiedAt` is stamped after the webhook answers, so a check on
 * a fixed schedule — SSL, once a day — always lands slightly short of the cooldown, and without
 * this a three-day cooldown repeats every four days. Half the smallest cooldown (1 minute).
 */
const REPEAT_SLACK_MS = 30_000;

/** True while notifications for this incident are suppressed. */
export function isMuted(alert: { mutedUntil: Date | null }, now = Date.now()): boolean {
  return alert.mutedUntil !== null && alert.mutedUntil.getTime() > now;
}

/** Which failover button an alert carries: suggest mode asks to switch, DR asks to come back. */
function failoverButton(alert: Alert): Notification['failover'] {
  if (alert.kind !== 'failover') return undefined;
  if (alert.state === 'suggested') return 'switch';
  if (alert.state === 'dr') return 'failBack';
  return undefined;
}

@Injectable()
export class AlertsService {
  private readonly logger = new Logger(AlertsService.name);
  private readonly notifiers: Notifier[] = [];

  constructor(
    private readonly config: WatchcatConfigService,
    private readonly prisma: PrismaService,
  ) {
    const { slack, discord, discordBot } = config.alerts;
    if (slack) this.notifiers.push(new SlackNotifier(slack.webhookUrl));
    if (discord) this.notifiers.push(new DiscordNotifier(discord.webhookUrl));
    if (discordBot) {
      // The people who may act on an alert are the ones a repeat in its thread has to reach.
      this.notifiers.push(
        new DiscordBotNotifier(discordBot.token, discordBot.channelId, discordBot.allowedUserIds),
      );
    }

    if (this.notifiers.length === 0) {
      this.logger.warn(
        'No alert channel configured — alerts will be recorded and shown in the dashboard, ' +
          'but nothing will be sent. Set SLACK_WEBHOOK_URL or DISCORD_WEBHOOK_URL.',
      );
    } else {
      this.logger.log(`Alert channels: ${this.notifiers.map((n) => n.name).join(', ')}`);
    }
  }

  get channels(): string[] {
    return this.notifiers.map((n) => n.name);
  }

  findOpen(fingerprint: string): Promise<Alert | null> {
    return this.prisma.alert.findFirst({
      where: { fingerprint, resolvedAt: null },
      orderBy: { id: 'desc' },
    });
  }

  /**
   * Records that a condition is firing, and notifies if this is news.
   *
   * It is news when (a) the condition was not already firing, (b) its `state` changed — the
   * situation escalated — or (c) the cooldown for its severity has passed since the last
   * notification. Everything else updates the stored row silently so the dashboard stays
   * current, and so does everything at all while the incident is muted.
   */
  async raise(input: AlertInput): Promise<void> {
    const existing = await this.findOpen(input.fingerprint);

    if (!existing) {
      const created = await this.prisma.alert.create({
        data: {
          kind: input.kind,
          targetKey: input.targetKey,
          severity: input.severity,
          title: input.title,
          message: input.message,
          fingerprint: input.fingerprint,
          state: input.state ?? null,
        },
      });
      await this.deliver(created);
      return;
    }

    const stateChanged = (existing.state ?? null) !== (input.state ?? null);
    const cooldownMs = this.cooldownMsFor(input.severity);
    const dueForRepeat =
      cooldownMs > 0 &&
      existing.notifiedAt !== null &&
      Date.now() - existing.notifiedAt.getTime() >= cooldownMs - REPEAT_SLACK_MS;

    const updated = await this.prisma.alert.update({
      where: { id: existing.id },
      data: {
        severity: input.severity,
        title: input.title,
        message: input.message,
        state: input.state ?? null,
      },
    });

    // A muted incident stays current in the dashboard but says nothing — including when it
    // escalates. Half-muting would make the badge a lie, and the mute expires on its own.
    if (isMuted(updated)) return;

    // notifiedAt === null means the previous delivery attempt failed; retry it.
    if (stateChanged || dueForRepeat || existing.notifiedAt === null) {
      await this.deliver(updated);
    }
  }

  /** How long the same fingerprint stays silent before it is announced again. */
  private cooldownMsFor(severity: AlertSeverity): number {
    const { cooldownMinutes } = this.config.alerts;
    const minutes = severity === 'critical' ? cooldownMinutes.critical : cooldownMinutes.warning;
    return minutes * 60_000;
  }

  /**
   * Silences one open incident for `minutes`, without touching the condition behind it.
   *
   * For the critical you have seen and cannot deal with right now: the row stays open and stays
   * in the dashboard, the checks keep running, and only the notifications stop. The mute always
   * expires, and it dies with the incident — if this resolves and later fires again, that is a
   * new incident and it announces itself.
   */
  async mute(id: number, minutes: number): Promise<Alert> {
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_MUTE_MINUTES) {
      throw new BadRequestException(
        `\`minutes\` must be a whole number between 1 and ${MAX_MUTE_MINUTES}.`,
      );
    }
    const alert = await this.prisma.alert.findUnique({ where: { id } });
    if (!alert) throw new NotFoundException(`No alert with id ${id}.`);
    if (alert.resolvedAt !== null) {
      throw new ConflictException('This alert is already resolved — there is nothing to mute.');
    }
    return this.prisma.alert.update({
      where: { id },
      data: { mutedUntil: new Date(Date.now() + minutes * 60_000) },
    });
  }

  /**
   * Lifts a mute.
   *
   * Deliberately does not notify on the spot. The next poll re-raises the condition, and the
   * cooldown decides from `notifiedAt` — so an unmuted critical is announced within the minute
   * anyway, without a duplicate for something the user is already looking at.
   */
  async unmute(id: number): Promise<Alert> {
    const alert = await this.prisma.alert.findUnique({ where: { id } });
    if (!alert) throw new NotFoundException(`No alert with id ${id}.`);
    return this.prisma.alert.update({ where: { id }, data: { mutedUntil: null } });
  }

  /** Marks a condition as no longer firing, and sends a recovery notice if it was announced. */
  async resolve(fingerprint: string, recoveryMessage?: string): Promise<void> {
    const existing = await this.findOpen(fingerprint);
    if (!existing) return;

    await this.prisma.alert.updateMany({
      where: { fingerprint, resolvedAt: null },
      data: { resolvedAt: new Date() },
    });

    if (existing.notifiedAt && this.config.alerts.notifyRecovery && !isMuted(existing)) {
      await this.send({
        severity: 'info',
        kind: existing.kind as Notification['kind'],
        targetKey: existing.targetKey,
        title: `Resolved: ${existing.title}`,
        message: recoveryMessage ?? 'Back to normal.',
        at: new Date(),
        threadId: existing.threadId ?? undefined,
      });
    }

    // Muting controls announcements only. The thread still belongs to the resolved incident.
    if (existing.threadId) {
      for (const notifier of this.notifiers) {
        try {
          await notifier.deleteThread?.(existing.threadId);
        } catch (error) {
          this.logger.warn(`Could not delete thread ${existing.threadId}: ${String(error)}`);
        }
      }
    }
  }

  /** Resolves every unresolved alert for a kind/target whose fingerprint is not in `keep`. */
  async resolveOthers(kind: string, targetKey: string, keep: string[]): Promise<void> {
    await this.resolveWhere(
      { kind, targetKey, fingerprint: { notIn: keep } },
      'Condition no longer applies.',
    );
  }

  /**
   * Resolves every open alert of a kind whose target is not in `keepTargetKeys`.
   *
   * For boot-time reconciliation after a config change: the rules that would normally resolve
   * these alerts only ever run for configured targets, so without this an alert on a removed
   * target stays "active" forever. Recovery notices say "no longer tracked" rather than
   * "back to normal", because nothing was fixed — it was dropped.
   */
  async resolveForRemovedTargets(kind: string, keepTargetKeys: string[]): Promise<void> {
    await this.resolveWhere({ kind, targetKey: { notIn: keepTargetKeys } }, 'No longer tracked.');
  }

  private async resolveWhere(where: Prisma.AlertWhereInput, message: string): Promise<void> {
    const open = await this.prisma.alert.findMany({ where: { ...where, resolvedAt: null } });
    for (const alert of open) {
      await this.resolve(alert.fingerprint, message);
    }
  }

  /**
   * Removes one alert from the history.
   *
   * Refused while the alert is still open: the row is what stops `raise()` from treating the
   * next poll as a brand-new incident, so deleting it would only bring the alert — and the
   * notification — straight back. Fix the cause, or Forget the container, and it resolves.
   */
  async dismiss(id: number): Promise<void> {
    const alert = await this.prisma.alert.findUnique({ where: { id } });
    if (!alert) throw new NotFoundException(`No alert with id ${id}.`);
    if (alert.resolvedAt === null) {
      throw new ConflictException(
        'This alert is still active. It can be dismissed once the condition is resolved.',
      );
    }
    await this.prisma.alert.delete({ where: { id } });
  }

  /** Removes every resolved alert from the history. */
  async clearResolved(): Promise<{ removed: number }> {
    const { count } = await this.prisma.alert.deleteMany({ where: { resolvedAt: { not: null } } });
    return { removed: count };
  }

  /** Sends a one-off message without recording an incident. Used by the "test alert" button. */
  async sendTest(): Promise<{ channels: string[] }> {
    await this.send({
      severity: 'info',
      kind: 'container',
      targetKey: 'watchcat',
      title: 'Test alert from watchcat',
      message: 'If you can read this, your webhook is wired up correctly. No action needed.',
      at: new Date(),
    });
    return { channels: this.channels };
  }

  private async deliver(alert: Alert): Promise<void> {
    const { delivered, threadId } = await this.send({
      severity: alert.severity as AlertSeverity,
      kind: alert.kind as Notification['kind'],
      targetKey: alert.targetKey,
      title: alert.title,
      message: alert.message,
      at: alert.createdAt,
      alertId: alert.id,
      forgettable: alert.kind === 'container' && alert.state === 'missing',
      failover: failoverButton(alert),
      threadId: alert.threadId ?? undefined,
    });

    if (delivered) {
      await this.prisma.alert.update({
        where: { id: alert.id },
        // A successful Slack delivery says nothing about whether the Discord thread still exists.
        data: { notifiedAt: new Date(), threadId: threadId ?? alert.threadId },
      });
    }
  }

  /**
   * `delivered` is true when at least one channel accepted the message (or none are configured);
   * `threadId` is the thread the incident now lives in, when a channel keeps one.
   */
  private async send(notification: Notification): Promise<{ delivered: boolean } & Delivery> {
    if (this.notifiers.length === 0) return { delivered: true };

    const results = await Promise.allSettled(
      this.notifiers.map((notifier) => notifier.send(notification)),
    );

    let anySucceeded = false;
    let threadId: string | undefined;
    results.forEach((result, index) => {
      if (result.status === 'fulfilled') {
        anySucceeded = true;
        threadId ??= result.value?.threadId;
      } else {
        this.logger.error(
          `${this.notifiers[index].name} delivery failed: ${String(result.reason)}`,
        );
      }
    });

    return { delivered: anySucceeded, threadId };
  }
}
