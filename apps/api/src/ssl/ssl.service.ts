import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import { CronJob } from 'cron';
import { AlertsService } from '../alerts/alerts.service.js';
import type { SslTargetConfig } from '../config/config.schema.js';
import { WatchcatConfigService } from '../config/config.service.js';
import { HostsService } from '../hosts/hosts.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { inspectCertificate, type CertInspection } from './ssl.checker.js';

const CONCURRENCY = 5;
const BOOT_DELAY_MS = 5_000;

/** `example.net:443` through DNS, `DR/example.net:443` on one host — like `TK/web` for containers. */
function targetKey(target: { host: string; port: number; via: string }): string {
  return `${target.via ? `${target.via}/` : ''}${target.host}:${target.port}`;
}

/** One certificate read: a configured name, on one server. */
interface CertCheck {
  target: SslTargetConfig;
  /** The `hosts[].name` dialled, or "" for DNS. */
  via: string;
  /** What the TLS connection goes to. The name itself still travels as SNI. */
  dial: string;
  key: string;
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
    private readonly hosts: HostsService,
  ) {}

  /**
   * Expands each target into the reads it asks for. A host without an agent has no address to
   * dial here, so it is skipped with an error rather than silently checked through DNS.
   */
  private checksFor(targets: SslTargetConfig[]): CertCheck[] {
    const checks: CertCheck[] = [];
    for (const target of targets) {
      if (!target.hosts) {
        checks.push({ target, via: '', dial: target.host, key: targetKey({ ...target, via: '' }) });
        continue;
      }
      for (const name of target.hosts) {
        const host = this.hosts.hosts.find((h) => h.name === name);
        if (host?.transport.kind !== 'agent') {
          this.logger.error(
            `ssl: ${target.host} names host "${name}", which is not a host with an agentUrl, ` +
              'so there is no address to check it on.',
          );
          continue;
        }
        checks.push({
          target,
          via: name,
          dial: new URL(host.transport.agentUrl).hostname,
          key: targetKey({ ...target, via: name }),
        });
      }
    }
    return checks;
  }

  onModuleInit(): void {
    const { enabled, schedule, timezone, targets } = this.config.ssl;

    // Not awaited: this can send recovery notices, and a webhook round-trip must not hold up
    // `listen()` — the compose healthcheck would time out before the API ever answered.
    void this.pruneRemovedTargets(enabled ? targets : []);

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
   * Drops the stored state of targets that are no longer in the config.
   *
   * Config changes only arrive with a restart, so boot is the one moment to reconcile. Without
   * this a host removed from `ssl.targets` keeps its row in the dashboard forever, and any
   * alert it had open stays "active" with nothing left to ever resolve it.
   */
  private async pruneRemovedTargets(targets: SslTargetConfig[]): Promise<void> {
    // No watchcat.yml means "running with defaults", which is a mistake to fix, not a decision
    // to forget everything: leave the stored state alone until the file is back.
    if (this.config.sourcePath === null) return;

    try {
      const keep = this.checksFor(targets).map((check) => check.key);
      // Alerts first, and independently of the rows: an open alert can outlive its row.
      await this.alerts.resolveForRemovedTargets('ssl', keep);

      const stored = await this.prisma.certStatus.findMany({
        select: { host: true, port: true, via: true },
      });
      const stale = stored.filter((row) => !keep.includes(targetKey(row)));
      if (stale.length === 0) return;

      await this.prisma.certStatus.deleteMany({ where: { OR: stale } });
      this.logger.log(
        `Forgot ${stale.length} certificate target(s) no longer in config: ` +
          stale.map(targetKey).join(', '),
      );
    } catch (error) {
      this.logger.error(`Could not prune removed SSL targets: ${String(error)}`);
    }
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
      const targets = this.checksFor(this.config.ssl.targets);
      let failures = 0;

      for (let i = 0; i < targets.length; i += CONCURRENCY) {
        const batch = targets.slice(i, i + CONCURRENCY);
        const results = await Promise.allSettled(batch.map((check) => this.checkOne(check)));
        results.forEach((result, index) => {
          if (result.status === 'rejected') {
            failures += 1;
            this.logger.error(
              `Certificate check for ${batch[index].key} failed: ` + String(result.reason),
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

  private async checkOne({ target, via, dial, key }: CertCheck): Promise<void> {
    const result = await inspectCertificate(dial, target.port, {
      serverName: target.serverName ?? target.host,
      timeoutMs: this.config.ssl.timeoutMs,
    });

    await this.prisma.certStatus.upsert({
      where: { host_port_via: { host: target.host, port: target.port, via } },
      create: {
        host: target.host,
        port: target.port,
        via,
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

    // The bare name as before, prefixed with the host when the check was made on one.
    const name = key.replace(/:\d+$/, '');
    const band = this.bandFor(daysLeft);
    if (band) {
      active.push(fp.expiry);
      const expired = daysLeft <= 0;
      await this.alerts.raise({
        kind: 'ssl',
        targetKey: key,
        severity: expired || daysLeft <= this.config.ssl.criticalDays ? 'critical' : 'warning',
        title: expired
          ? `Certificate EXPIRED: ${name}`
          : `Certificate expires in ${daysLeft} day(s): ${name}`,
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
