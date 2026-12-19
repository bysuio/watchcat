import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import Docker from 'dockerode';
import { AlertsService } from '../alerts/alerts.service.js';
import { WatchcatConfigService } from '../config/config.service.js';
import { FailoverService } from '../failover/failover.service.js';
import { AgentClient } from '../hosts/agent.client.js';
import { describeError, OutageClock } from '../hosts/outage.js';
import { targetKey, type ResolvedHost } from '../hosts/host.types.js';
import { HostsService } from '../hosts/hosts.service.js';
import { HISTORY_RETENTION_DAYS } from '../maintenance/retention.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { matchesAny } from './glob.js';

/** One machine, plus the Docker client used to reach it when the transport is Docker's own. */
interface PolledHost {
  resolved: ResolvedHost;
  /** null when containers come from a watchcat-agent instead of a Docker daemon. */
  docker: Docker | null;
  /** Whether the endpoint is a local socket file (as opposed to a tcp:// or https:// host). */
  endpointIsSocket: boolean;
}

interface Observation {
  host: ResolvedHost;
  name: string;
  containerId: string;
  image: string;
  state: string;
  health: string;
  startedAt: Date | null;
  restartCount: number;
  ok: boolean;
  reason: string | null;
}

/**
 * The name `docker compose up` gives a container while it recreates `name`: the old container's
 * id (12 hex) and `_name`. It lives for one poll or so and is then renamed to `name`, so tracking
 * it pages "has disappeared" for a container that is running fine under its real name — and that
 * alert never resolves, because the temporary name never comes back. `name` itself is tracked.
 */
const COMPOSE_RECREATE_NAME = /^[0-9a-f]{12}_./;

function daemonFingerprint(host: ResolvedHost): string {
  return `container:${targetKey(host, '_daemon')}:unreachable`;
}

/** Turns a Docker daemon url into dockerode options. Validation of the scheme is the schema's job. */
export function clientOptions(url: string): {
  options: Docker.DockerOptions;
  endpointIsSocket: boolean;
} {
  const parsed = new URL(url);
  if (parsed.protocol === 'unix:') {
    return { options: { socketPath: parsed.pathname }, endpointIsSocket: true };
  }
  const protocol = parsed.protocol === 'https:' ? 'https' : 'http';
  const port = parsed.port ? Number(parsed.port) : protocol === 'https' ? 2376 : 2375;
  return { options: { host: parsed.hostname, port, protocol }, endpointIsSocket: false };
}

@Injectable()
export class DockerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DockerService.name);
  private readonly hosts: PolledHost[];
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private lastRunAt: Date | null = null;
  /** Hosts already logged as not reporting containers, so the notice appears once, not per poll. */
  private readonly quietHosts = new Set<string>();
  private readonly outages: OutageClock;

  constructor(
    private readonly config: WatchcatConfigService,
    private readonly prisma: PrismaService,
    private readonly alerts: AlertsService,
    hostsService: HostsService,
    private readonly agents: AgentClient,
    private readonly failover: FailoverService,
  ) {
    this.hosts = hostsService.hosts.map((resolved) => this.client(resolved));
    this.outages = new OutageClock(config.alerts.unreachableAfterSeconds * 1_000);
  }

  /** Builds the Docker client for a host, or none at all when an agent answers for it. */
  private client(resolved: ResolvedHost): PolledHost {
    if (resolved.transport.kind === 'agent') {
      return { resolved, docker: null, endpointIsSocket: false };
    }

    if (resolved.transport.kind === 'docker') {
      const { options, endpointIsSocket } = clientOptions(resolved.transport.url);
      return { resolved, docker: new Docker(options), endpointIsSocket };
    }

    // Decide the DOCKER_HOST precedence in the resolver rather than leaning on dockerode's: it
    // only ignores an explicit `socketPath` for tcp:// and ssh:// hosts, so a unix:// DOCKER_HOST
    // would be silently lost. An empty options object makes dockerode read DOCKER_HOST itself.
    const { dockerUrl, dockerSocketPath } = resolved.transport;
    return {
      resolved,
      docker: dockerUrl ? new Docker() : new Docker({ socketPath: dockerSocketPath }),
      endpointIsSocket: dockerUrl ? dockerUrl.startsWith('unix://') : true,
    };
  }

  onModuleInit(): void {
    if (!this.config.docker.enabled) {
      // Not awaited: it may send recovery notices, and `listen()` must not wait on a webhook.
      void this.pruneRemovedContainers();
      this.logger.log('Docker monitoring disabled by config.');
      return;
    }

    const intervalMs = this.config.docker.intervalSeconds * 1_000;
    this.logger.log(
      `Polling ${this.hosts.map((h) => `${h.resolved.name} (${h.resolved.endpoint})`).join(', ')} ` +
        `every ${this.config.docker.intervalSeconds}s.`,
    );
    // Prune strictly before any poll, the interval included: a poll that ran first would see a
    // newly excluded container vanish from the list and page "has disappeared" — the very alert
    // prune exists to prevent. Still not awaited, so `listen()` does not wait on recovery
    // webhooks.
    void this.pruneRemovedContainers().then(() => {
      void this.poll();
      this.timer = setInterval(() => void this.poll(), intervalMs);
      this.timer.unref();
    });
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  get status() {
    return { running: this.running, lastRunAt: this.lastRunAt };
  }

  /** Polls every host in turn. One host being unreachable does not stop the others. */
  async poll(): Promise<void> {
    if (this.running) return;
    this.running = true;

    try {
      for (const host of this.hosts) {
        await this.pollHost(host);
      }
      this.lastRunAt = new Date();
    } finally {
      this.running = false;
    }
  }

  private async pollHost(host: PolledHost): Promise<void> {
    // Whether a container list came back. A failure after it (SQLite, say) says nothing about
    // whether the host is reachable, and must not run failover's unreachable clock.
    let observed = false;
    try {
      const observations = await this.observe(host);
      observed = true;

      // The agent on this host was started with container reporting off. Returning early
      // matters: falling through would find nothing and page that every container disappeared.
      if (observations === null) {
        this.failover.hostBlind(host.resolved.name);
        if (!this.quietHosts.has(host.resolved.name)) {
          this.quietHosts.add(host.resolved.name);
          this.logger.log(
            `${host.resolved.name} reports host resources only (its agent runs with ` +
              'WATCHCAT_AGENT_DOCKER=false); its containers are not being watched.',
          );
        }
        return;
      }

      this.outages.recovered(host.resolved.name);
      await this.alerts.resolve(
        daemonFingerprint(host.resolved),
        `Reconnected to the Docker daemon at \`${host.resolved.endpoint}\`; ` +
          `${observations.length} watched container(s).`,
      );

      const seen = new Set<string>();
      for (const observation of observations) {
        seen.add(observation.name);
        await this.reconcile(observation);
      }
      await this.reconcileMissing(host.resolved, seen);
      // `starting` passes `judge()` so a restart is not paged, but for failover it is not up yet:
      // a container in a restart loop is `starting` between crashes, and counting that as
      // healthy would restart the failover clock every time a poll caught it.
      await this.failover.hostObserved(
        host.resolved.name,
        new Map(observations.map((o) => [o.name, o.ok && o.health !== 'starting'])),
      );
    } catch (error) {
      if (observed) this.failover.hostBlind(host.resolved.name);
      else await this.failover.hostUnreachable(host.resolved.name);
      // A failed poll means we are blind, which is worse than any single unhealthy container.
      this.logger.error(
        `Docker poll failed for ${host.resolved.name} (${host.resolved.endpoint}): ` +
          describeError(error),
      );
      // A drop shorter than `alerts.unreachableAfterSeconds` is logged, not paged: it recovers
      // within a poll or two, and a critical that resolves itself in the same minute is noise.
      if (!this.outages.failed(host.resolved.name)) return;
      // Raising the alert writes to SQLite, which is itself likely to fail when the host is
      // unhealthy enough to break the Docker poll. `poll()` is called as `void this.poll()`
      // from the interval, so letting that reject would kill the process.
      await this.raiseDaemonAlert(host, error).catch((cause) =>
        this.logger.error(`Could not record the Docker daemon alert: ${String(cause)}`),
      );
    }
  }

  private async raiseDaemonAlert(host: PolledHost, error: unknown): Promise<void> {
    const where = host.resolved.implicit ? '' : ` on ${host.resolved.name}`;
    const viaAgent = host.resolved.transport.kind === 'agent';
    await this.alerts.raise({
      kind: 'container',
      targetKey: targetKey(host.resolved, '_daemon'),
      severity: 'critical',
      title: viaAgent
        ? `Cannot reach the watchcat agent${where}`
        : `Cannot reach the Docker daemon${where}`,
      message:
        `watchcat could not talk to \`${host.resolved.endpoint}\`, so container ` +
        `health${where} is not being monitored right now.\nReason: ${describeError(error)}\n\n` +
        (viaAgent
          ? 'Check that watchcat-agent is running on that host, that the port is reachable, ' +
            'and that `hosts[].token` matches its WATCHCAT_AGENT_TOKEN.'
          : host.endpointIsSocket
            ? 'Check that the socket is mounted into the watchcat container and readable.'
            : 'Check that the Docker host (or socket proxy) at that address is up and reachable.'),
      fingerprint: daemonFingerprint(host.resolved),
      state: 'unreachable',
    });
  }

  /**
   * Stops tracking containers the current config no longer covers.
   *
   * Config changes only arrive with a restart. Without this, a name added to `docker.exclude`
   * or a host removed from `hosts` is dropped from the poll, so `reconcileMissing()` flips it
   * to "missing" and pages a critical alert; and `enabled: false` leaves every row and open
   * alert active forever.
   */
  private async pruneRemovedContainers(): Promise<void> {
    // No watchcat.yml means "running with defaults" — a mistake to fix, not a decision to forget
    // everything. Leave the stored state alone until the file is back.
    if (this.config.sourcePath === null) return;

    try {
      const { enabled } = this.config.docker;
      const hostsByName = new Map(this.hosts.map((host) => [host.resolved.name, host.resolved]));
      const known = await this.prisma.containerStatus.findMany({
        select: { host: true, name: true },
      });

      const kept: string[] = [];
      const stale: { host: string; name: string }[] = [];
      for (const row of known) {
        const host = hostsByName.get(row.host);
        if (enabled && host && this.isWatched(row.name)) kept.push(targetKey(host, row.name));
        else stale.push(row);
      }

      // The daemon alerts share kind "container"; keep them while polling continues.
      const daemons = this.hosts.map((host) => targetKey(host.resolved, '_daemon'));
      await this.alerts.resolveForRemovedTargets('container', enabled ? [...kept, ...daemons] : []);
      if (stale.length > 0) {
        await this.prisma.containerStatus.deleteMany({ where: { OR: stale } });
        this.logger.log(
          `Forgot ${stale.length} container(s) no longer covered by config: ` +
            stale.map((row) => `${row.host}/${row.name}`).join(', '),
        );
      }
    } catch (error) {
      this.logger.error(`Could not prune removed containers: ${String(error)}`);
    }
  }

  private isWatched(name: string): boolean {
    const { include, exclude } = this.config.docker;
    return (
      name !== '' &&
      !COMPOSE_RECREATE_NAME.test(name) &&
      matchesAny(name, include) &&
      !matchesAny(name, exclude)
    );
  }

  /** Null means this host does not report containers at all, which is not a failure. */
  private async observe(host: PolledHost): Promise<Observation[] | null> {
    if (host.resolved.transport.kind === 'agent') return this.observeViaAgent(host.resolved);
    return this.observeViaDocker(host);
  }

  private async observeViaAgent(host: ResolvedHost): Promise<Observation[] | null> {
    const snapshot = await this.agents.snapshot(host);

    if (snapshot.containers === null) {
      // A daemon the agent could not reach is a real outage and belongs in the daemon alert;
      // container reporting being switched off is a configuration choice and is not.
      if (snapshot.containerError !== null) throw new Error(snapshot.containerError);
      return null;
    }

    return snapshot.containers
      .filter((facts) => this.isWatched(facts.name))
      .map((facts) => {
        const startedAt = facts.startedAt ? new Date(facts.startedAt) : null;
        return this.judge({
          host,
          name: facts.name,
          containerId: facts.containerId,
          image: facts.image,
          state: facts.state,
          health: facts.health,
          startedAt: startedAt && !Number.isNaN(startedAt.getTime()) ? startedAt : null,
          restartCount: facts.restartCount,
        });
      });
  }

  private async observeViaDocker(host: PolledHost): Promise<Observation[]> {
    const docker = host.docker;
    if (docker === null) throw new Error(`Host ${host.resolved.name} has no Docker client.`);

    const list = await docker.listContainers({ all: true });
    const watched = list.filter((info) =>
      this.isWatched((info.Names?.[0] ?? '').replace(/^\//, '')),
    );

    const observations: Observation[] = [];
    for (const info of watched) {
      // inspect() is the only source of Health.Status and RestartCount. One call per watched
      // container per poll is acceptable at on-prem container counts.
      const details = await docker.getContainer(info.Id).inspect();
      const startedAt = details.State.StartedAt ? new Date(details.State.StartedAt) : null;

      observations.push(
        this.judge({
          host: host.resolved,
          name: details.Name.replace(/^\//, ''),
          containerId: details.Id,
          image: details.Config.Image,
          state: details.State.Status,
          health: details.State.Health?.Status ?? 'none',
          startedAt: startedAt && !Number.isNaN(startedAt.getTime()) ? startedAt : null,
          restartCount: details.RestartCount ?? 0,
        }),
      );
    }

    return observations;
  }

  /**
   * Decides whether an observed container counts as healthy.
   *
   * Deliberately on this side of the wire rather than in the agent: what counts as healthy is
   * policy, and policy lives in watchcat.yml so that changing it never means redeploying agents.
   */
  private judge(facts: Omit<Observation, 'ok' | 'reason'>): Observation {
    const { treatNoHealthcheckAsOk } = this.config.docker;

    let ok = true;
    let reason: string | null = null;
    if (facts.state !== 'running') {
      ok = false;
      reason = `container is ${facts.state}`;
    } else if (facts.health === 'unhealthy') {
      ok = false;
      reason = 'HEALTHCHECK reports unhealthy';
    } else if (facts.health === 'none' && !treatNoHealthcheckAsOk) {
      ok = false;
      reason = 'no HEALTHCHECK defined';
    }

    return { ...facts, ok, reason };
  }

  private async reconcile(observation: Observation): Promise<void> {
    const { host, name } = observation;
    const key = targetKey(host, name);
    const previous = await this.prisma.containerStatus.findUnique({
      where: { host_name: { host: host.name, name } },
    });

    // `starting` says nothing yet: a restart has not shown it fixed anything, and the container
    // that was failing before it often fails again once the start period is over. It neither
    // resolves an open alert nor resets either streak.
    const settling = observation.ok && observation.health === 'starting';
    const failStreak = settling
      ? (previous?.failStreak ?? 0)
      : observation.ok
        ? 0
        : (previous?.failStreak ?? 0) + 1;
    const okStreak = settling
      ? (previous?.okStreak ?? 0)
      : observation.ok
        ? (previous?.okStreak ?? 0) + 1
        : 0;

    await this.prisma.containerStatus.upsert({
      where: { host_name: { host: host.name, name } },
      create: {
        host: host.name,
        name,
        containerId: observation.containerId,
        image: observation.image,
        state: observation.state,
        health: observation.health,
        startedAt: observation.startedAt,
        restartCount: observation.restartCount,
        ok: observation.ok,
        failStreak,
        okStreak,
      },
      update: {
        containerId: observation.containerId,
        image: observation.image,
        state: observation.state,
        health: observation.health,
        startedAt: observation.startedAt,
        restartCount: observation.restartCount,
        ok: observation.ok,
        failStreak,
        okStreak,
        checkedAt: new Date(),
      },
    });

    const before = previous ? `${previous.state}/${previous.health}` : null;
    const after = `${observation.state}/${observation.health}`;
    if (before && before !== after) {
      await this.prisma.containerEvent.create({
        data: {
          host: host.name,
          containerId: observation.containerId,
          name,
          from: before,
          to: after,
        },
      });
    }

    const fingerprint = `container:${key}:unhealthy`;

    // A container observed at all is by definition not missing any more. Recreating a container
    // (`docker compose up --force-recreate`) can be caught mid-swap by a poll, and without this
    // the "has disappeared" alert would stay critical forever while the grid shows it healthy.
    await this.alerts.resolve(
      `container:${key}:missing`,
      `\`${key}\` is present again (${after}).`,
    );

    if (observation.ok) {
      if (okStreak >= this.config.docker.successesBeforeResolve) {
        await this.alerts.resolve(
          fingerprint,
          `\`${key}\` is running and healthy again (${after}, ${okStreak} healthy polls).`,
        );
      }
      return;
    }

    // Ride out the restart window: a container that is briefly down between polls is noise.
    if (failStreak < this.config.docker.failuresBeforeAlert) {
      this.logger.warn(
        `${key}: ${observation.reason} (${failStreak}/${this.config.docker.failuresBeforeAlert})`,
      );
      return;
    }

    await this.alerts.raise({
      kind: 'container',
      targetKey: key,
      severity:
        observation.state === 'running' && !this.servesARecord(host, name) ? 'warning' : 'critical',
      title: `Container ${key}: ${observation.reason}`,
      message:
        `\`${key}\` (${observation.image}) — ${observation.reason}.\n` +
        `State: ${after} · restarts: ${observation.restartCount} · ` +
        `failed polls: ${failStreak}`,
      fingerprint,
      state: after,
    });
  }

  /**
   * Whether a failover record points at this container. Unhealthy there is an outage users see,
   * so it repeats on the critical cooldown — a warning would say it once and then hold back
   * for days, while the service stays down.
   */
  private servesARecord(host: ResolvedHost, name: string): boolean {
    return this.config.failover.targets.some(
      (target) => target.host === host.name && target.containers.includes(name),
    );
  }

  /** Alerts on containers we were watching on `host` that are no longer present there at all. */
  private async reconcileMissing(host: ResolvedHost, seen: Set<string>): Promise<void> {
    const known = await this.prisma.containerStatus.findMany({ where: { host: host.name } });

    for (const container of known) {
      if (seen.has(container.name)) continue;
      if (container.state === 'missing') continue;

      const key = targetKey(host, container.name);
      await this.prisma.containerStatus.update({
        where: { id: container.id },
        data: { state: 'missing', health: 'none', ok: false, checkedAt: new Date() },
      });
      await this.prisma.containerEvent.create({
        data: {
          host: host.name,
          containerId: container.containerId,
          name: container.name,
          from: `${container.state}/${container.health}`,
          to: 'missing',
        },
      });

      await this.alerts.raise({
        kind: 'container',
        targetKey: key,
        severity: 'critical',
        title: `Container ${key} has disappeared`,
        message:
          `\`${key}\` was being watched but no longer exists on ` +
          `${host.implicit ? 'this host' : host.name}.\n` +
          'It was removed, renamed, or excluded by config. ' +
          'Use "Forget" in the dashboard to stop tracking it now; otherwise it is dropped ' +
          `automatically after ${HISTORY_RETENTION_DAYS} days.`,
        fingerprint: `container:${key}:missing`,
        state: 'missing',
      });
    }
  }

  /**
   * Forgets containers that have been `missing` since before `cutoff`, resolving their alerts.
   * `checkedAt` is written once when a container goes missing and never touched again while it
   * stays missing, so it is the "missing since" timestamp.
   */
  async forgetMissingBefore(cutoff: Date): Promise<number> {
    const stale = await this.prisma.containerStatus.findMany({
      where: { state: 'missing', checkedAt: { lt: cutoff } },
      select: { host: true, name: true },
    });
    for (const row of stale) await this.forget(row.host, row.name);
    return stale.length;
  }

  /**
   * `forget()` by the alert's target key (`host/name`, or a bare name on the implicit host).
   * False when no configured host owns that key.
   */
  async forgetTarget(key: string): Promise<boolean> {
    for (const { resolved } of this.hosts) {
      const prefix = resolved.implicit ? '' : `${resolved.name}/`;
      if (!key.startsWith(prefix)) continue;
      await this.forget(resolved.name, key.slice(prefix.length));
      return true;
    }
    return false;
  }

  /** Stops tracking a container, so a deliberate removal stops alerting. */
  async forget(hostName: string, name: string): Promise<void> {
    const host = this.hosts.find((h) => h.resolved.name === hostName)?.resolved;
    // A row from a host that is no longer configured has no live alerts to resolve; prune
    // already took care of them. Only its stored status is left.
    if (host) {
      const key = targetKey(host, name);
      await this.alerts.resolve(`container:${key}:missing`, 'No longer tracked.');
      await this.alerts.resolve(`container:${key}:unhealthy`, 'No longer tracked.');
    }
    await this.prisma.containerStatus.deleteMany({ where: { host: hostName, name } });
  }
}
