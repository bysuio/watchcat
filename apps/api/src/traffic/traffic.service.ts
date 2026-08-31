import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { AlertsService } from '../alerts/alerts.service.js';
import type { TrafficTargetConfig } from '../config/config.schema.js';
import { WatchcatConfigService } from '../config/config.service.js';
import { globToRegExp } from '../docker/glob.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { LogTailer } from './log-tailer.js';
import { createParser, type AccessLogEntry, type LogParser } from './log-parser.js';
import { percentile } from './percentile.js';

const MINUTE_MS = 60_000;
const FLUSH_MS = 15_000;
/** Latency samples kept per target per minute. Plenty for a stable p95, bounded in memory. */
const LATENCY_SAMPLE_CAP = 2_000;
/** Log lines dated further than this from now are ignored as clock skew or a replayed file. */
const MAX_CLOCK_SKEW_MS = 2 * 60 * MINUTE_MS * 60;
export const UNMATCHED_TARGET = '_unmatched';

interface Accumulator {
  requests: number;
  s2xx: number;
  s3xx: number;
  s4xx: number;
  s5xx: number;
  bytes: number;
  sumMs: number;
  maxMs: number;
  latencyCount: number;
  latencies: number[];
}

interface Matcher {
  name: string;
  hosts: RegExp[];
  upstreams: RegExp[];
  pathPrefix: string[];
  config: TrafficTargetConfig;
}

function emptyAccumulator(): Accumulator {
  return {
    requests: 0,
    s2xx: 0,
    s3xx: 0,
    s4xx: 0,
    s5xx: 0,
    bytes: 0,
    sumMs: 0,
    maxMs: 0,
    latencyCount: 0,
    latencies: [],
  };
}

@Injectable()
export class TrafficService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TrafficService.name);
  private readonly buckets = new Map<string, Map<number, Accumulator>>();
  private matchers: Matcher[] = [];
  private parser: LogParser = createParser('json');
  private tailer: LogTailer | null = null;
  private flushTimer: NodeJS.Timeout | null = null;
  private flushing = false;
  private formatWarningIssued = false;

  private readonly stats = {
    linesRead: 0,
    linesParsed: 0,
    linesUnmatched: 0,
    lastLineAt: null as Date | null,
    tailing: false,
  };

  constructor(
    private readonly config: WatchcatConfigService,
    private readonly prisma: PrismaService,
    private readonly alerts: AlertsService,
  ) {}

  onModuleInit(): void {
    const traffic = this.config.traffic;
    if (!traffic.enabled) {
      this.logger.log('Traffic monitoring disabled by config.');
      return;
    }

    this.parser = createParser(traffic.format);
    this.matchers = traffic.targets.map((target) => ({
      name: target.name,
      hosts: target.hosts.map(globToRegExp),
      upstreams: target.upstreams.map(globToRegExp),
      pathPrefix: target.pathPrefix,
      config: target,
    }));

    this.warnAboutUnusableRules();

    this.tailer = new LogTailer(traffic.accessLogPath);
    this.tailer.on('line', (line: string) => this.onLine(line));
    this.tailer.on('rotate', () => this.logger.log('Access log rotated; following the new file.'));
    this.tailer.on('missing', (path: string) =>
      this.logger.warn(`Access log ${path} does not exist yet — waiting for it to appear.`),
    );
    this.tailer.on('error', (error: Error) =>
      this.logger.error(`Access log tail error: ${error.message}`),
    );
    this.tailer.start();
    this.stats.tailing = true;

    this.logger.log(
      `Tailing ${traffic.accessLogPath} (${traffic.format}) for ${this.matchers.length} target(s).`,
    );

    this.flushTimer = setInterval(() => void this.flush(), FLUSH_MS);
    this.flushTimer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    this.tailer?.stop();
    if (this.flushTimer) clearInterval(this.flushTimer);
    await this.flush();
  }

  get status() {
    return {
      enabled: this.config.traffic.enabled,
      format: this.config.traffic.format,
      accessLogPath: this.config.traffic.accessLogPath,
      ...this.stats,
      targets: this.matchers.map((m) => m.name),
    };
  }

  /** Flags configuration that can never match, which is the most common setup mistake. */
  private warnAboutUnusableRules(): void {
    const traffic = this.config.traffic;

    if (traffic.targets.length === 0) {
      this.logger.warn('Traffic monitoring is on but no targets are configured.');
    }

    for (const target of traffic.targets) {
      if (
        target.hosts.length === 0 &&
        target.upstreams.length === 0 &&
        target.pathPrefix.length === 0
      ) {
        this.logger.warn(
          `Traffic target "${target.name}" has no hosts/upstreams/pathPrefix rules, ` +
            'so it will never match a request.',
        );
      }

      if (
        traffic.format === 'combined' &&
        (target.hosts.length > 0 || target.upstreams.length > 0)
      ) {
        this.logger.warn(
          `Traffic target "${target.name}" matches on hosts/upstreams, but the "combined" log ` +
            'format carries neither. Use the JSON log_format from docs/nginx.md, or match on ' +
            'pathPrefix.',
        );
      }
    }
  }

  private onLine(line: string): void {
    this.stats.linesRead += 1;
    this.stats.lastLineAt = new Date();

    const entry = this.parser(line);
    if (!entry) {
      this.warnOnFormatMismatch();
      return;
    }
    this.stats.linesParsed += 1;

    const target = this.match(entry);
    if (!target) {
      this.stats.linesUnmatched += 1;
      if (!this.config.traffic.captureUnmatched) return;
      this.accumulate(UNMATCHED_TARGET, entry);
      return;
    }

    this.accumulate(target, entry);
  }

  /** A configured format that does not fit the log produces silence; say so once, loudly. */
  private warnOnFormatMismatch(): void {
    if (this.formatWarningIssued || this.stats.linesRead < 100) return;
    if (this.stats.linesParsed / this.stats.linesRead >= 0.5) return;

    this.formatWarningIssued = true;
    this.logger.error(
      `Only ${this.stats.linesParsed} of ${this.stats.linesRead} access-log lines parsed as ` +
        `"${this.config.traffic.format}". The traffic.format setting probably does not match ` +
        `${this.config.traffic.accessLogPath}. See docs/nginx.md.`,
    );
  }

  private match(entry: AccessLogEntry): string | null {
    for (const matcher of this.matchers) {
      if (entry.host && matcher.hosts.some((r) => r.test(entry.host as string)))
        return matcher.name;
      if (entry.upstream && matcher.upstreams.some((r) => r.test(entry.upstream as string))) {
        return matcher.name;
      }
      if (entry.path && matcher.pathPrefix.some((p) => (entry.path as string).startsWith(p))) {
        return matcher.name;
      }
    }
    return null;
  }

  private accumulate(target: string, entry: AccessLogEntry): void {
    const bucketMs = Math.floor(entry.at.getTime() / MINUTE_MS) * MINUTE_MS;
    if (Math.abs(bucketMs - Date.now()) > MAX_CLOCK_SKEW_MS) return;

    let minutes = this.buckets.get(target);
    if (!minutes) {
      minutes = new Map();
      this.buckets.set(target, minutes);
    }

    let acc = minutes.get(bucketMs);
    if (!acc) {
      acc = emptyAccumulator();
      minutes.set(bucketMs, acc);
    }

    acc.requests += 1;
    acc.bytes += entry.bytes;
    if (entry.status >= 500) acc.s5xx += 1;
    else if (entry.status >= 400) acc.s4xx += 1;
    else if (entry.status >= 300) acc.s3xx += 1;
    else if (entry.status >= 200) acc.s2xx += 1;

    if (entry.latencyMs !== undefined) {
      acc.sumMs += entry.latencyMs;
      acc.latencyCount += 1;
      if (entry.latencyMs > acc.maxMs) acc.maxMs = entry.latencyMs;
      if (acc.latencies.length < LATENCY_SAMPLE_CAP) {
        acc.latencies.push(entry.latencyMs);
      } else {
        // Reservoir sampling keeps the retained sample representative of the whole minute.
        const index = Math.floor(Math.random() * acc.latencyCount);
        if (index < LATENCY_SAMPLE_CAP) acc.latencies[index] = entry.latencyMs;
      }
    }
  }

  /**
   * Writes every in-memory minute to the database, then finalises the minutes that are over:
   * their alert rules are evaluated once and the accumulator is dropped.
   *
   * The current, still-filling minute is written too, so the dashboard is live rather than
   * always a minute behind.
   */
  async flush(): Promise<void> {
    if (this.flushing) return;
    this.flushing = true;

    try {
      const currentMinute = Math.floor(Date.now() / MINUTE_MS) * MINUTE_MS;

      for (const [target, minutes] of this.buckets) {
        for (const [bucketMs, acc] of minutes) {
          await this.persist(target, bucketMs, acc);
          if (bucketMs < currentMinute) {
            await this.evaluateCompletedMinute(target, acc);
            minutes.delete(bucketMs);
          }
        }
        if (minutes.size === 0) this.buckets.delete(target);
      }

      await this.evaluateSilence();
    } catch (error) {
      this.logger.error(`Traffic flush failed: ${String(error)}`);
    } finally {
      this.flushing = false;
    }
  }

  private async persist(target: string, bucketMs: number, acc: Accumulator): Promise<void> {
    const values = {
      requests: acc.requests,
      s2xx: acc.s2xx,
      s3xx: acc.s3xx,
      s4xx: acc.s4xx,
      s5xx: acc.s5xx,
      bytes: acc.bytes,
      avgMs: acc.latencyCount > 0 ? acc.sumMs / acc.latencyCount : 0,
      p95Ms: percentile(acc.latencies, 0.95),
      maxMs: acc.maxMs,
    };

    await this.prisma.trafficBucket.upsert({
      where: { target_bucketStart: { target, bucketStart: new Date(bucketMs) } },
      create: { target, bucketStart: new Date(bucketMs), ...values },
      update: values,
    });
  }

  private async evaluateCompletedMinute(target: string, acc: Accumulator): Promise<void> {
    const rules = this.matchers.find((m) => m.name === target)?.config.alerts;
    if (!rules) return;

    const errorFingerprint = `traffic:${target}:error-rate`;
    if (rules.errorRatePercent !== undefined) {
      const rate = acc.requests > 0 ? (acc.s5xx / acc.requests) * 100 : 0;
      const enoughTraffic = acc.requests >= rules.minRequests;

      if (enoughTraffic && rate > rules.errorRatePercent) {
        await this.alerts.raise({
          kind: 'traffic',
          targetKey: target,
          severity: 'critical',
          title: `${target}: ${rate.toFixed(1)}% of requests returned 5xx`,
          message:
            `In the last minute \`${target}\` served ${acc.requests} request(s), ` +
            `${acc.s5xx} of them 5xx (${rate.toFixed(1)}%, threshold ${rules.errorRatePercent}%).`,
          fingerprint: errorFingerprint,
          state: 'firing',
        });
      } else if (acc.s5xx === 0 || enoughTraffic) {
        await this.alerts.resolve(
          errorFingerprint,
          `\`${target}\` is back under ${rules.errorRatePercent}% 5xx.`,
        );
      }
    }

    const rpmFingerprint = `traffic:${target}:rpm`;
    if (rules.maxRequestsPerMinute !== undefined) {
      if (acc.requests > rules.maxRequestsPerMinute) {
        await this.alerts.raise({
          kind: 'traffic',
          targetKey: target,
          severity: 'warning',
          title: `${target}: ${acc.requests} requests in one minute`,
          message:
            `\`${target}\` handled ${acc.requests} request(s) in the last minute, ` +
            `above the configured limit of ${rules.maxRequestsPerMinute}.`,
          fingerprint: rpmFingerprint,
          state: 'firing',
        });
      } else {
        await this.alerts.resolve(rpmFingerprint, `\`${target}\` is back under the rate limit.`);
      }
    }
  }

  /** Raises an alert for a target that used to receive traffic and has now gone quiet. */
  private async evaluateSilence(): Promise<void> {
    for (const matcher of this.matchers) {
      const minutes = matcher.config.alerts.noTrafficMinutes;
      if (minutes === undefined) continue;

      const since = new Date(Date.now() - minutes * MINUTE_MS);
      const [recent, everSeen] = await Promise.all([
        this.prisma.trafficBucket.aggregate({
          _sum: { requests: true },
          where: { target: matcher.name, bucketStart: { gte: since } },
        }),
        this.prisma.trafficBucket.count({ where: { target: matcher.name } }),
      ]);

      const fingerprint = `traffic:${matcher.name}:silent`;
      const requests = recent._sum.requests ?? 0;

      if (everSeen > 0 && requests === 0) {
        await this.alerts.raise({
          kind: 'traffic',
          targetKey: matcher.name,
          severity: 'warning',
          title: `${matcher.name} has received no requests for ${minutes} minutes`,
          message:
            `\`${matcher.name}\` normally receives traffic but nothing has reached it in the ` +
            `last ${minutes} minutes. The service, its upstream, or nginx routing may be down.`,
          fingerprint,
          state: 'silent',
        });
      } else if (requests > 0) {
        await this.alerts.resolve(fingerprint, `\`${matcher.name}\` is receiving requests again.`);
      }
    }
  }
}
