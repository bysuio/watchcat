import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import {
  cpuUsagePercent,
  diskUsagePercent,
  memoryUsagePercent,
  readHost,
  type CpuCounters,
  type DiskReading,
  type HostReading,
} from '@watchcat/host-metrics';
import { AlertsService } from '../alerts/alerts.service.js';
import { WatchcatConfigService } from '../config/config.service.js';
import { matchesAny } from '../docker/glob.js';
import { AgentClient } from '../hosts/agent.client.js';
import type { ResolvedHost } from '../hosts/host.types.js';
import { HostsService } from '../hosts/hosts.service.js';
import { describeError, OutageClock } from '../hosts/outage.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { formatBytes, formatUptime } from './format.js';
import { bandFor, pollsToSustain, SustainTracker, type Band } from './thresholds.js';

/**
 * Where the host's filesystem tree is mounted into the api container.
 *
 * `/proc/stat` and `/proc/meminfo` are not namespaced, so CPU and memory read correctly with no
 * mount at all. The mount table and `statfs()` are namespaced, so without this the only
 * filesystem visible is the image's own overlay — which is why disks simply do not appear
 * rather than appearing wrong.
 */
const HOST_ROOT = process.env.WATCHCAT_HOST_ROOT ?? '/host';

/** A disk must drop this many percentage points below a threshold to clear that level. */
const DISK_RECOVERY_MARGIN = 1;

interface Reading {
  host: HostReading;
  /** Version of the agent that produced this, or null for a host read directly. */
  agentVersion: string | null;
}

@Injectable()
export class SystemService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SystemService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private lastRunAt: Date | null = null;
  /** Previous CPU counters per host. Usage is a delta, so the first poll cannot produce one. */
  private readonly previousCpu = new Map<string, CpuCounters>();
  private readonly sustain = new SustainTracker();
  private warnedAboutMissingDisks = false;
  private readonly outages: OutageClock;

  constructor(
    private readonly config: WatchcatConfigService,
    private readonly prisma: PrismaService,
    private readonly alerts: AlertsService,
    private readonly hosts: HostsService,
    private readonly agents: AgentClient,
  ) {
    this.outages = new OutageClock(config.alerts.unreachableAfterSeconds * 1_000);
  }

  onModuleInit(): void {
    if (!this.config.system.enabled) {
      // Not awaited: it may send recovery notices, and `listen()` must not wait on a webhook.
      void this.pruneRemovedHosts();
      this.logger.log('Host resource monitoring disabled by config.');
      return;
    }

    const targets = this.hosts.resourceHosts;
    if (targets.length === 0) {
      void this.pruneRemovedHosts();
      this.logger.warn(
        'Host resource monitoring is on, but no configured host can report resources. A host ' +
          'reached over `url` (a Docker daemon or socket proxy) exposes no CPU, memory or disk ' +
          'figures at all. Give a remote host an `agentUrl` pointing at a watchcat-agent, and ' +
          'add a bare `- name: <something>` entry to `hosts` for the machine watchcat itself ' +
          'runs on. See docs/configuration.md#hosts.',
      );
      return;
    }

    const intervalMs = this.config.system.intervalSeconds * 1_000;
    this.logger.log(
      `Reading resources from ${targets.map((h) => `${h.name} (${h.endpoint})`).join(', ')} ` +
        `every ${this.config.system.intervalSeconds}s.`,
    );
    // Prune before the first poll for the same reason the container poller does: a host dropped
    // from config must be forgotten, not reported as unreachable.
    void this.pruneRemovedHosts().then(() => {
      void this.poll();
      this.timer = setInterval(() => void this.poll(), intervalMs);
      this.timer.unref();
    });
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  get status() {
    return {
      running: this.running,
      lastRunAt: this.lastRunAt,
      hosts: this.hosts.resourceHosts.length,
    };
  }

  /** Reads every host in turn. One host being unreachable does not stop the others. */
  async poll(): Promise<void> {
    if (this.running) return;
    this.running = true;

    try {
      for (const host of this.hosts.resourceHosts) {
        await this.pollHost(host).catch((error: unknown) =>
          // Writing the failure needs SQLite, which is itself likely to be failing when the host
          // is unhealthy enough to break the read. `poll()` is called as `void this.poll()`, so
          // letting this reject would kill the process.
          this.logger.error(`Could not record resources for ${host.name}: ${String(error)}`),
        );
      }
      this.lastRunAt = new Date();
    } finally {
      this.running = false;
    }
  }

  private async pollHost(host: ResolvedHost): Promise<void> {
    let reading: Reading;
    try {
      reading = await this.read(host);
    } catch (error) {
      this.logger.error(
        `Resource read failed for ${host.name} (${host.endpoint}): ${describeError(error)}`,
      );
      await this.recordUnreachable(host, error);
      return;
    }

    this.outages.recovered(host.name);
    await this.alerts.resolve(
      `system:${host.name}:unreachable`,
      `Reading resources from \`${host.name}\` again.`,
    );

    const cpuPercent = this.cpuPercentFor(host.name, reading.host.cpu);
    const memoryPercent = reading.host.memory ? memoryUsagePercent(reading.host.memory) : null;
    const disks = this.watchedDisks(reading.host.disks);
    const diskPercents = disks.map((disk) => ({ disk, percent: diskUsagePercent(disk) }));
    const worstDisk = diskPercents.reduce<number | null>(
      (worst, entry) =>
        entry.percent === null ? worst : worst === null ? entry.percent : Math.max(worst, entry.percent),
      null,
    );

    await this.persist(host, reading, { cpuPercent, memoryPercent, worstDisk, disks: diskPercents });
    await this.evaluate(host, reading, { cpuPercent, memoryPercent, disks: diskPercents });
    this.warnIfNoDisksVisible(host, disks.length);
  }

  private async read(host: ResolvedHost): Promise<Reading> {
    if (host.transport.kind === 'agent') {
      const snapshot = await this.agents.snapshot(host);
      return { host: snapshot.host, agentVersion: snapshot.agent.version };
    }
    return { host: await readHost({ hostRoot: HOST_ROOT }), agentVersion: null };
  }

  /**
   * CPU usage since the previous poll.
   *
   * Null on the first poll after a restart, and whenever the counters are not comparable — the
   * host rebooted, or the agent was replaced. Reporting 0% there would be indistinguishable
   * from an idle server.
   */
  private cpuPercentFor(hostName: string, counters: CpuCounters | null): number | null {
    if (counters === null) {
      this.previousCpu.delete(hostName);
      return null;
    }
    const previous = this.previousCpu.get(hostName);
    this.previousCpu.set(hostName, counters);
    return previous ? cpuUsagePercent(previous, counters) : null;
  }

  private watchedDisks(disks: DiskReading[]): DiskReading[] {
    const { include, exclude } = this.config.system.disk;
    return disks.filter((disk) => matchesAny(disk.path, include) && !matchesAny(disk.path, exclude));
  }

  private warnIfNoDisksVisible(host: ResolvedHost, count: number): void {
    if (count > 0 || this.warnedAboutMissingDisks) return;
    if (host.transport.kind !== 'local') return;
    this.warnedAboutMissingDisks = true;
    this.logger.warn(
      `No filesystems are visible for ${host.name}. Inside a container the host's disks are ` +
        `only reachable through a bind mount: add \`- /:${HOST_ROOT}:ro\` to the api service ` +
        '(see docker-compose.yml). CPU and memory are unaffected.',
    );
  }

  private async persist(
    host: ResolvedHost,
    reading: Reading,
    computed: {
      cpuPercent: number | null;
      memoryPercent: number | null;
      worstDisk: number | null;
      disks: { disk: DiskReading; percent: number | null }[];
    },
  ): Promise<void> {
    const { host: reported } = reading;
    const now = new Date();

    const status = {
      ok: true,
      error: null,
      agentVersion: reading.agentVersion,
      hostname: reported.hostname,
      uptimeSeconds: Math.round(reported.uptimeSeconds),
      load1: reported.loadavg[0],
      load5: reported.loadavg[1],
      load15: reported.loadavg[2],
      cpuCount: reported.cpu?.count ?? null,
      cpuPercent: computed.cpuPercent,
      memoryTotalBytes: reported.memory?.totalBytes ?? null,
      memoryAvailableBytes: reported.memory?.availableBytes ?? null,
      memoryPercent: computed.memoryPercent,
      swapTotalBytes: reported.memory?.swapTotalBytes ?? null,
      swapFreeBytes: reported.memory?.swapFreeBytes ?? null,
      checkedAt: now,
    };

    await this.prisma.hostStatus.upsert({
      where: { host: host.name },
      create: { host: host.name, ...status },
      update: status,
    });

    for (const { disk, percent } of computed.disks) {
      const row = {
        device: disk.device,
        fstype: disk.fstype,
        totalBytes: disk.totalBytes,
        usedBytes: disk.usedBytes,
        availableBytes: disk.availableBytes,
        percent: percent ?? 0,
        checkedAt: now,
      };
      await this.prisma.hostDisk.upsert({
        where: { host_path: { host: host.name, path: disk.path } },
        create: { host: host.name, path: disk.path, ...row },
        update: row,
      });
    }

    // A filesystem that was unmounted, or newly excluded by config, must stop being charted.
    await this.prisma.hostDisk.deleteMany({
      where: { host: host.name, path: { notIn: computed.disks.map(({ disk }) => disk.path) } },
    });

    await this.prisma.hostMetric.create({
      data: {
        host: host.name,
        at: now,
        cpuPercent: computed.cpuPercent,
        memoryPercent: computed.memoryPercent,
        diskPercent: computed.worstDisk,
        load1: reported.loadavg[0],
      },
    });
  }

  private async evaluate(
    host: ResolvedHost,
    reading: Reading,
    computed: {
      cpuPercent: number | null;
      memoryPercent: number | null;
      disks: { disk: DiskReading; percent: number | null }[];
    },
  ): Promise<void> {
    const { system } = this.config;
    const keep = [`system:${host.name}:unreachable`];

    // CPU and memory both need to hold before they are worth a notification; a server that
    // briefly pins every core during a deploy is doing its job.
    const cpuFingerprint = `system:${host.name}:cpu`;
    keep.push(cpuFingerprint);
    if (computed.cpuPercent !== null) {
      const required = pollsToSustain(system.cpu.forMinutes, system.intervalSeconds);
      const band = bandFor(computed.cpuPercent, system.cpu);
      const cores = reading.host.cpu?.count ?? 0;
      await this.applyBand({
        fingerprint: cpuFingerprint,
        hostName: host.name,
        band,
        sustained: this.sustain.record(cpuFingerprint, band, required),
        required,
        title: `CPU on ${host.name} at ${computed.cpuPercent.toFixed(1)}%`,
        message:
          `\`${host.name}\` — CPU at ${computed.cpuPercent.toFixed(1)}% ` +
          `(warn ${system.cpu.warnPercent}%, critical ${system.cpu.criticalPercent}%).\n` +
          `Load: ${reading.host.loadavg.map((load: number) => load.toFixed(2)).join(' / ')} across ${cores} core(s) · ` +
          `up ${formatUptime(reading.host.uptimeSeconds)}`,
        recovery: `CPU on \`${host.name}\` is back to ${computed.cpuPercent.toFixed(1)}%.`,
      });
    }

    const memoryFingerprint = `system:${host.name}:memory`;
    keep.push(memoryFingerprint);
    if (computed.memoryPercent !== null && reading.host.memory) {
      const memory = reading.host.memory;
      const required = pollsToSustain(system.memory.forMinutes, system.intervalSeconds);
      const band = bandFor(computed.memoryPercent, system.memory);
      const swap =
        memory.swapTotalBytes > 0
          ? `\nSwap: ${formatBytes(memory.swapTotalBytes - memory.swapFreeBytes)} of ` +
            `${formatBytes(memory.swapTotalBytes)} in use`
          : '';
      await this.applyBand({
        fingerprint: memoryFingerprint,
        hostName: host.name,
        band,
        sustained: this.sustain.record(memoryFingerprint, band, required),
        required,
        title: `Memory on ${host.name} at ${computed.memoryPercent.toFixed(1)}%`,
        message:
          `\`${host.name}\` — ${formatBytes(memory.totalBytes - memory.availableBytes)} of ` +
          `${formatBytes(memory.totalBytes)} in use, ${formatBytes(memory.availableBytes)} available ` +
          `(warn ${system.memory.warnPercent}%, critical ${system.memory.criticalPercent}%).${swap}`,
        recovery: `Memory on \`${host.name}\` is back to ${computed.memoryPercent.toFixed(1)}%.`,
      });
    }

    // Disk has no sustain window on purpose: a full disk does not recover on its own, so
    // waiting five minutes to mention it only delays the fix.
    for (const { disk, percent } of computed.disks) {
      const fingerprint = `system:${host.name}:disk:${disk.path}`;
      keep.push(fingerprint);
      if (percent === null) continue;
      const band = await this.diskBand(fingerprint, percent);
      await this.applyBand({
        fingerprint,
        hostName: host.name,
        band,
        sustained: true,
        required: 1,
        title: `Disk ${disk.path} on ${host.name} is ${percent.toFixed(1)}% full`,
        message:
          `\`${host.name}:${disk.path}\` — ${formatBytes(disk.usedBytes)} of ` +
          `${formatBytes(disk.usedBytes + disk.availableBytes)} used, ` +
          `${formatBytes(disk.availableBytes)} free ` +
          `(warn ${system.disk.warnPercent}%, critical ${system.disk.criticalPercent}%).\n` +
          `Device: ${disk.device}${disk.fstype ? ` (${disk.fstype})` : ''}`,
        recovery: `\`${host.name}:${disk.path}\` is back to ${percent.toFixed(1)}% full.`,
      });
    }

    // Closes out alerts for filesystems that have gone away since the last poll.
    await this.alerts.resolveOthers('system', host.name, keep);
  }

  /** Raise immediately, but keep the stored level across small dips, including after a restart. */
  private async diskBand(fingerprint: string, percent: number): Promise<Band> {
    const disk = this.config.system.disk;
    const band = bandFor(percent, disk);
    if (band === 'critical') return band;
    if (percent <= disk.warnPercent - DISK_RECOVERY_MARGIN) return 'ok';
    const nearCritical = percent > disk.criticalPercent - DISK_RECOVERY_MARGIN;
    if (band === 'warning' && !nearCritical) return band;

    const open = await this.alerts.findOpen(fingerprint);
    if (open?.state === 'critical' && nearCritical) return 'critical';
    return open ? 'warning' : band;
  }

  /** Raises, escalates or resolves one threshold alert according to the band it landed in. */
  private async applyBand(input: {
    fingerprint: string;
    hostName: string;
    band: Band;
    sustained: boolean;
    required: number;
    title: string;
    message: string;
    recovery: string;
  }): Promise<void> {
    if (input.band === 'ok') {
      await this.alerts.resolve(input.fingerprint, input.recovery);
      return;
    }

    if (!input.sustained) {
      this.logger.warn(
        `${input.title} (${this.sustain.streak(input.fingerprint)}/${input.required} polls)`,
      );
      return;
    }

    await this.alerts.raise({
      kind: 'system',
      targetKey: input.hostName,
      severity: input.band === 'critical' ? 'critical' : 'warning',
      title: input.title,
      message: input.message,
      fingerprint: input.fingerprint,
      // The band is the alert's state, so a warning escalating to critical re-notifies at once
      // instead of waiting out the cooldown.
      state: input.band,
    });
  }

  private async recordUnreachable(host: ResolvedHost, error: unknown): Promise<void> {
    // The counters are no longer comparable across the gap: a delta spanning an outage would
    // report an average over minutes of unknown state as if it were the current reading.
    this.previousCpu.delete(host.name);

    const status = { ok: false, error: describeError(error), checkedAt: new Date() };
    await this.prisma.hostStatus.upsert({
      where: { host: host.name },
      create: { host: host.name, ...status },
      update: status,
    });

    // The dashboard shows the failure at once; the page waits out `alerts.unreachableAfterSeconds`,
    // because a drop that short recovers on its own and its alert would resolve in the same minute.
    if (!this.outages.failed(host.name)) return;

    const viaAgent = host.transport.kind === 'agent';
    await this.alerts.raise({
      kind: 'system',
      targetKey: host.name,
      severity: 'warning',
      title: `Cannot read resources from ${host.name}`,
      message:
        `watchcat could not read CPU, memory or disk from \`${host.endpoint}\`, so ` +
        `\`${host.name}\` is not being watched for resource pressure right now.\n` +
        `Reason: ${describeError(error)}\n\n` +
        (viaAgent
          ? 'Check that watchcat-agent is running on that host, that the port is reachable, ' +
            'and that `hosts[].token` matches its WATCHCAT_AGENT_TOKEN.'
          : 'Check that /proc is readable inside the api container.'),
      fingerprint: `system:${host.name}:unreachable`,
      state: 'unreachable',
    });
  }

  /**
   * Forgets hosts the current config no longer covers.
   *
   * Config changes only arrive with a restart. Without this, a host removed from `hosts` keeps
   * its stored readings and its open alerts forever — nothing polls it, so nothing ever
   * resolves them.
   */
  private async pruneRemovedHosts(): Promise<void> {
    // No watchcat.yml means "running with defaults" — a mistake to fix, not a decision to act
    // on. Leave the stored state alone until the file is back.
    if (this.config.sourcePath === null) return;

    try {
      const keep = this.config.system.enabled
        ? new Set(this.hosts.resourceHosts.map((host) => host.name))
        : new Set<string>();

      this.agents.forget(keep);
      this.sustain.retain(new Set());
      await this.alerts.resolveForRemovedTargets('system', [...keep]);

      const stale = await this.prisma.hostStatus.findMany({
        where: { host: { notIn: [...keep] } },
        select: { host: true },
      });
      if (stale.length === 0) return;

      const names = stale.map((row) => row.host);
      const where = { host: { in: names } };
      await this.prisma.hostDisk.deleteMany({ where });
      await this.prisma.hostMetric.deleteMany({ where });
      await this.prisma.hostStatus.deleteMany({ where });
      this.logger.log(`Forgot resources for ${names.length} host(s): ${names.join(', ')}`);
    } catch (error) {
      this.logger.error(`Could not prune removed hosts: ${String(error)}`);
    }
  }
}
