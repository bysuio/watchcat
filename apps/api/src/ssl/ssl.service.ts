import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import { CronJob } from 'cron';
import { AlertsService } from '../alerts/alerts.service.js';
import type { SslTargetConfig } from '../config/config.schema.js';
import { WatchcatConfigService } from '../config/config.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { inspectCertificate, type CertInspection } from './ssl.checker.js';

const CONCURRENCY = 5;
const BOOT_DELAY_MS = 5_000;

function targetKey(target: SslTargetConfig): string {
  return `${target.host}:${target.port}`;
}

/** Formats a date the way a human reads an expiry: `2026-09-07 (UTC)`. */
function formatDay(date: Date): string {
  return `${date.toISOString().slice(0, 10)} (UTC)`;
}

@Injectable()
export class SslService implements OnModuleInit {
  private readonly logger = new Logger(SslService.name);
  private running = false;
  private lastRunAt: Date | null = null;
  private lastRunFailures = 0;

  constructor(
    private readonly config: WatchcatConfigService,
    private readonly prisma: PrismaService,
    private readonly alerts: AlertsService,
    private readonly scheduler: SchedulerRegistry,
  ) {}

  onModuleInit(): void {
    const { enabled, schedule, timezone, targets } = this.config.ssl;
    if (!enabled) {
      this.logger.log('SSL monitoring disabled by config.');
      return;
    }
    if (targets.length === 0) {
      this.logger.warn('SSL monitoring is on but no targets are configured.');
      return;
    }

    let job: CronJob;
    try {
      job = CronJob.from({
        cronTime: schedule,
        onTick: () => void this.runAll(),
        timeZone: timezone,
        start: false,
      });
    } catch (error) {
      throw new Error(
        `Invalid ssl.schedule ${JSON.stringify(schedule)} or ssl.timezone ` +
          `${JSON.stringify(timezone)}: ${String(error)}`,
      );
    }

    this.scheduler.addCronJob('ssl-check', job);
    job.start();
    this.logger.log(
      `Watching ${targets.length} certificate(s) on schedule "${schedule}" (${timezone}).`,
    );

    // Run once shortly after boot so the dashboard is populated without waiting for the cron.
    setTimeout(() => void this.runAll(), BOOT_DELAY_MS).unref();
  }

  get status() {
    return {
      running: this.running,
      lastRunAt: this.lastRunAt,
      lastRunFailures: this.lastRunFailures,
    };
  }

  /**
   * Checks every configured certificate. Concurrent calls are collapsed into one run.
   *
   * Never rejects: both callers are fire-and-forget (`void this.runAll()` from the cron tick and
   * the boot timer), so a throw here — an upsert losing a race with the traffic flush for the
   * SQLite write lock, say — would surface as an unhandled rejection and take the process down.
   */
  async runAll(): Promise<void> {
    if (this.running) {
      this.logger.debug('SSL check already in progress, skipping this trigger.');
      return;
    }
    this.running = true;

    try {
      const targets = this.config.ssl.targets;
      let failures = 0;

      for (let i = 0; i < targets.length; i += CONCURRENCY) {
        const batch = targets.slice(i, i + CONCURRENCY);
        const results = await Promise.allSettled(batch.map((target) => this.checkOne(target)));
        results.forEach((result, index) => {
          if (result.status === 'rejected') {
            failures += 1;
            this.logger.error(
              `Certificate check for ${batch[index].host}:${batch[index].port} failed: ` +
                String(result.reason),
            );
          }
        });
      }

      this.lastRunFailures = failures;
      // A run where nothing got through must not leave the dashboard reading "checked just
      // now" — that is the one moment the stale timestamp matters most.
      if (targets.length === 0 || failures < targets.length) this.lastRunAt = new Date();
      else if (targets.length > 0) {
        this.logger.error(`All ${targets.length} certificate check(s) failed this run.`);
      }
    } catch (error) {
      this.logger.error(`SSL check run failed: ${String(error)}`);
    } finally {
      this.running = false;
    }
  }

  private async checkOne(target: SslTargetConfig): Promise<void> {
    const key = targetKey(target);
    const result = await inspectCertificate(target.host, target.port, {
      serverName: target.serverName,
      timeoutMs: this.config.ssl.timeoutMs,
    });

    await this.prisma.certStatus.upsert({
      where: { host_port: { host: target.host, port: target.port } },
      create: {
        host: target.host,
        port: target.port,
        ok: result.ok && !result.chainError,
        issuer: result.issuer,
        subject: result.subject,
        altNames: result.altNames,
        notBefore: result.notBefore,
        notAfter: result.notAfter,
        daysLeft: result.daysLeft,
        error: result.error ?? result.chainError,
      },
      update: {
        ok: result.ok && !result.chainError,
        issuer: result.issuer ?? null,
        subject: result.subject ?? null,
        altNames: result.altNames ?? null,
        notBefore: result.notBefore ?? null,
        notAfter: result.notAfter ?? null,
        daysLeft: result.daysLeft ?? null,
        error: result.error ?? result.chainError ?? null,
        checkedAt: new Date(),
      },
    });

    await this.reconcileAlerts(target, key, result);
  }

  private async reconcileAlerts(
    target: SslTargetConfig,
    key: string,
    result: CertInspection,
  ): Promise<void> {
    const active: string[] = [];
    const fp = {
      unreachable: `ssl:${key}:unreachable`,
      untrusted: `ssl:${key}:untrusted`,
      expiry: `ssl:${key}:expiry`,
    };

    if (!result.ok) {
      active.push(fp.unreachable);
      await this.alerts.raise({
        kind: 'ssl',
        targetKey: key,
        severity: 'critical',
        title: `TLS check failed for ${key}`,
        message: `Could not read a certificate from \`${key}\`.\nReason: ${result.error}`,
        fingerprint: fp.unreachable,
        state: 'unreachable',
      });
      await this.alerts.resolveOthers('ssl', key, active);
      return;
    }

    const daysLeft = result.daysLeft ?? 0;
    const notAfter = result.notAfter ? formatDay(result.notAfter) : 'unknown';
    const issuer = result.issuer ? ` Issued by ${result.issuer}.` : '';

    // A trust failure that is *caused* by expiry is already covered by the expiry alert below;
    // raising both would double-notify the same problem.
    if (result.chainError && daysLeft > 0) {
      active.push(fp.untrusted);
      await this.alerts.raise({
        kind: 'ssl',
        targetKey: key,
        severity: 'critical',
        title: `Certificate not trusted: ${key}`,
        message:
          `The certificate served by \`${key}\` did not validate.\n` +
          `Reason: ${result.chainError}\nExpires: ${notAfter}.${issuer}`,
        fingerprint: fp.untrusted,
        state: result.chainError,
      });
    }

    const band = this.bandFor(daysLeft);
    if (band) {
      active.push(fp.expiry);
      const expired = daysLeft <= 0;
      await this.alerts.raise({
        kind: 'ssl',
        targetKey: key,
        severity: expired || daysLeft <= this.config.ssl.criticalDays ? 'critical' : 'warning',
        title: expired
          ? `Certificate EXPIRED: ${target.host}`
          : `Certificate expires in ${daysLeft} day(s): ${target.host}`,
        message: expired
          ? `The certificate for \`${key}\` expired on ${notAfter}.${issuer}`
          : `The certificate for \`${key}\` expires on ${notAfter} — ${daysLeft} day(s) left.${issuer}`,
        fingerprint: fp.expiry,
        state: band,
      });
    }

    await this.alerts.resolveOthers('ssl', key, active);
  }

  /**
   * Returns the alert band a certificate falls in, or null when it is comfortably valid.
   *
   * The band is the tightest configured threshold the certificate has crossed. Storing it as the
   * alert `state` is what makes 14 -> 7 -> 3 days re-notify while 7 -> 7 stays quiet.
   */
  private bandFor(daysLeft: number): string | null {
    if (daysLeft <= 0) return 'expired';
    const crossed = this.config.ssl.warnDays
      .filter((threshold) => daysLeft <= threshold)
      .sort((a, b) => a - b);
    return crossed.length > 0 ? `d${crossed[0]}` : null;
  }
}
