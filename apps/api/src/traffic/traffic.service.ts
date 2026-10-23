import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { AlertsService } from '../alerts/alerts.service.js';
import type { TrafficTargetConfig } from '../config/config.schema.js';
import { WatchcatConfigService } from '../config/config.service.js';
import { globToRegExp } from '../docker/glob.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { AgentClient } from '../hosts/agent.client.js';
import { HostsService } from '../hosts/hosts.service.js';
import { AgentLogSource } from './agent-log-source.js';
import { LogTailer } from './log-tailer.js';
import { createParser, type AccessLogEntry, type LogParser } from './log-parser.js';
import { percentile } from './percentile.js';

const MINUTE_MS = 60_000;
const FLUSH_MS = 15_000;
/** Latency samples kept per target per minute. Plenty for a stable p95, bounded in memory. */
const LATENCY_SAMPLE_CAP = 2_000;
/** Log lines dated further than this from now are ignored as clock skew or a replayed file. */
const MAX_CLOCK_SKEW_MS = 2 * 60 * MINUTE_MS;
/**
 * How long a finished minute stays in memory after its alert rules have run.
 *
 * Its database row holds absolute values, so a line arriving after the accumulator was dropped
 * would start a fresh one and overwrite the real total with just the stragglers. Keeping the
 * accumulator around lets late lines merge into it instead. Both nginx buffered logging
 * (`access_log ... buffer=32k flush=5s`) and the tailer's own poll interval deliver lines a few
 * seconds after the fact, so this is the normal case, not an edge case.
 */
const EVICTION_GRACE_MINUTES = 2;
/**
 * How long after a minute ends its alert rules are allowed to run.
 *
 * The rules see the accumulator once, so they must not see a half-read minute. nginx buffered
 * logging (`flush=5s`) plus the tailer's 1s poll means the tail of a minute can still be
 * arriving several seconds after the clock rolls over, and the 15s flush interval is not
 * aligned to the minute — it can land immediately after the boundary. Judging then would let a
 * 5xx burst confined to the last seconds of a minute go unreported, and would dismiss a busy
 * minute as being under `minRequests`. The cost is that a traffic alert lands this much later.
 */
const EVALUATION_GRACE_MS = 20_000;
export const UNMATCHED_TARGET = '_unmatched';
/** The host recorded for lines from watchcat's own `accessLogPath`, which no agent sent. */
export const LOCAL_LOG_HOST = '';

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
  /** Set once this minute's alert rules have run, so a late line cannot re-trigger them. */
  evaluated: boolean;
}

interface Matcher {
  name: string;
  hosts: RegExp[];
  upstreams: RegExp[];
  pathPrefix: string[];
  config: TrafficTargetConfig;
}

/**
 * One minute of one target. Stored per host, so the dashboard can show each machine's share;
 * judged as a whole, so TK and DR cannot raise and resolve the same alert against each other.
 */
interface Minute {
  total: Accumulator;
  byHost: Map<string, Accumulator>;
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
    evaluated: false,
  };
}

/** Counts one request into a minute's accumulator. */
function add(acc: Accumulator, entry: AccessLogEntry): void {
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

@Injectable()
export class TrafficService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TrafficService.name);
  private readonly buckets = new Map<string, Map<number, Minute>>();
  private matchers: Matcher[] = [];
  private parser: LogParser = createParser('json');
  private tailer: LogTailer | null = null;
  private flushTimer: NodeJS.Timeout | null = null;
  private flushInFlight: Promise<void> | null = null;
  private evictionHorizon = 0;
  private finalizing = false;
  private formatWarningIssued = false;

  private readonly stats = {
    linesRead: 0,
    linesParsed: 0,
    linesUnmatched: 0,
    linesTooLate: 0,
    lastLineAt: null as Date | null,
    tailing: false,
  };

  private agentLogs: AgentLogSource | null = null;

  constructor(
    private readonly config: WatchcatConfigService,
    private readonly prisma: PrismaService,
    private readonly alerts: AlertsService,
    private readonly hosts: HostsService,
    private readonly agents: AgentClient,
  ) {}

  onModuleInit(): void {
    const traffic = this.config.traffic;

    // Closes alerts on targets that are no longer configured; the rules that would resolve them
    // only run for configured targets. Skipped when running with defaults (no watchcat.yml),
    // which is a mistake to fix rather than every target being removed. Not awaited: recovery
    // notices go out over webhooks, and `listen()` must not wait on them.
    if (this.config.sourcePath !== null) {
      void this.alerts
        .resolveForRemovedTargets(
          'traffic',
          traffic.enabled ? traffic.targets.map((t) => t.name) : [],
        )
        .catch((error) =>
          this.logger.error(
            `Could not resolve alerts for removed traffic targets: ${String(error)}`,
          ),
        );
    }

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

    // Two sources, one pipeline. Both hand complete lines to `onLine`, and everything after
    // that — parsing, target matching, buckets, alerts — is shared.
    if (traffic.accessLogPath !== '') {
      this.tailer = new LogTailer(traffic.accessLogPath);
      this.tailer.on('line', (line: string) => this.onLine(line, LOCAL_LOG_HOST));
      this.tailer.on('rotate', () =>
        this.logger.log('Access log rotated; following the new file.'),
      );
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
    }

    this.agentLogs = new AgentLogSource({
      agents: this.agents,
      onLine: (line: string, host: string) => this.onLine(line, host),
    });
    this.agentLogs.start(this.hosts.hosts);

    if (this.tailer === null && this.hosts.hosts.every((h) => h.transport.kind !== 'agent')) {
      this.logger.warn(
        'Traffic monitoring is on but has no source: `traffic.accessLogPath` is empty and no ' +
          'host runs an agent. Set one, or nothing will ever be counted.',
      );
    }

    this.flushTimer = setInterval(() => void this.flush(), FLUSH_MS);
    this.flushTimer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    this.tailer?.stop();
    this.agentLogs?.stop();
    if (this.flushTimer) clearInterval(this.flushTimer);
    await this.flush();
    // The first await may have joined a run that started before the final lines were read.
    this.finalizing = true;
    await this.flush();
  }

  get status() {
    return {
      enabled: this.config.traffic.enabled,
      format: this.config.traffic.format,
      accessLogPath: this.config.traffic.accessLogPath,
      ...this.stats,
      /** Hosts whose agent is currently serving this log stream. */
      agentSources: this.agentLogs?.following ?? [],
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

  private onLine(line: string, host: string): void {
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
      this.accumulate(UNMATCHED_TARGET, entry, host);
      return;
    }

    this.accumulate(target, entry, host);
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

  private accumulate(target: string, entry: AccessLogEntry, host: string): void {
    const bucketMs = Math.floor(entry.at.getTime() / MINUTE_MS) * MINUTE_MS;
    if (Math.abs(bucketMs - Date.now()) > MAX_CLOCK_SKEW_MS) return;
    if (bucketMs < this.evictionHorizon) {
      this.stats.linesTooLate += 1;
      return;
    }

    let minutes = this.buckets.get(target);
    if (!minutes) {
      minutes = new Map();
      this.buckets.set(target, minutes);
    }

    let minute = minutes.get(bucketMs);
    if (!minute) {
      minute = { total: emptyAccumulator(), byHost: new Map() };
      minutes.set(bucketMs, minute);
    }
    let onHost = minute.byHost.get(host);
    if (!onHost) {
      onHost = emptyAccumulator();
      minute.byHost.set(host, onHost);
    }

    add(minute.total, entry);
    add(onHost, entry);
  }

  /**
   * Writes every in-memory minute to the database, runs the alert rules for minutes that have
   * just ended, and evicts accumulators once they are old enough that no more lines can arrive.
   *
   * The current, still-filling minute is written too, so the dashboard is live rather than
   * always a minute behind.
   *
   * Concurrent callers join the run in progress rather than skipping, so an awaited `flush()`
   * on shutdown always reflects a completed write.
   */
  flush(): Promise<void> {
    this.flushInFlight ??= this.runFlush().finally(() => {
      this.flushInFlight = null;
    });
    return this.flushInFlight;
  }

  private async runFlush(): Promise<void> {
    try {
      const currentMinute = Math.floor(Date.now() / MINUTE_MS) * MINUTE_MS;
      const evictBefore = currentMinute - EVICTION_GRACE_MINUTES * MINUTE_MS;

      // Raised before the loop, not after: the loop awaits a database write per bucket, and
      // `accumulate()` runs synchronously from the tailer's `line` events during those awaits.
      // A line landing after its bucket was deleted but before the horizon moved would rebuild
      // the accumulator from the stragglers alone, and the next persist would overwrite the
      // real total with them — the corruption the grace window exists to prevent.
      this.evictionHorizon = evictBefore;

      // On shutdown the tailer is already stopped, so no more lines can arrive and the grace
      // period has nothing left to wait for. Judging every ended minute is then strictly better
      // than letting the last ~80 seconds of alerts die with the process.
      const evaluateBefore = this.finalizing
        ? currentMinute - 1
        : Date.now() - MINUTE_MS - EVALUATION_GRACE_MS;

      for (const [target, minutes] of this.buckets) {
        for (const [bucketMs, minute] of minutes) {
          for (const [host, onHost] of minute.byHost) {
            await this.persist(host, target, bucketMs, onHost);
          }
          const acc = minute.total;

          // Rules run once per minute, and only once the minute has been fully read. A line
          // arriving later still merges into the accumulator and updates the stored row, but
          // must not re-fire or resolve the alert.
          if (bucketMs <= evaluateBefore && !acc.evaluated) {
            try {
              await this.evaluateCompletedMinute(target, acc);
              // Set only on success, so a transient write failure is retried on the next flush
              // rather than dropping a genuine outage minute.
              acc.evaluated = true;
            } catch (error) {
              // Contained per bucket on purpose. Letting this reach the outer catch would abort
              // the whole loop, so one deterministically failing bucket would stop every later
              // bucket from being persisted and stop the map from ever being evicted — the
              // dashboard would silently freeze. Retries here are bounded by eviction below.
              this.logger.error(
                `Alert rules for ${target} at ${new Date(bucketMs).toISOString()} failed: ` +
                  String(error),
              );
            }
          }

          if (bucketMs < evictBefore) minutes.delete(bucketMs);
        }
        if (minutes.size === 0) this.buckets.delete(target);
      }

      await this.evaluateSilence();
    } catch (error) {
      this.logger.error(`Traffic flush failed: ${String(error)}`);
    }
  }

  private async persist(
    host: string,
    target: string,
    bucketMs: number,
    acc: Accumulator,
  ): Promise<void> {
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
      where: { host_target_bucketStart: { host, target, bucketStart: new Date(bucketMs) } },
      create: { host, target, bucketStart: new Date(bucketMs), ...values },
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
