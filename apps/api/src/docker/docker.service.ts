import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import Docker from 'dockerode';
import { AlertsService } from '../alerts/alerts.service.js';
import { WatchcatConfigService } from '../config/config.service.js';
import type { DockerHostConfig } from '../config/config.schema.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { matchesAny } from './glob.js';

/** The host name stored for containers seen through `docker.socketPath` (no `docker.hosts`). */
export const LOCAL_HOST = 'local';

interface DockerHost {
  name: string;
  docker: Docker;
  /** What we dial — shown in the daemon alert so the reader knows which address to check. */
  endpoint: string;
  /** Whether `endpoint` is a local socket file (as opposed to a tcp:// or https:// host). */
  endpointIsSocket: boolean;
  /**
   * True for the single default host. Its containers keep bare names (`web`, not `local/web`)
   * so alerts and fingerprints stay identical to what single-host installs have always had.
   */
  implicit: boolean;
}

interface Observation {
  host: DockerHost;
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

/** Alert target for a container: `web` on the implicit host, `app-1/web` on a configured one. */
function targetKey(host: DockerHost, name: string): string {
  return host.implicit ? name : `${host.name}/${name}`;
}

function daemonFingerprint(host: DockerHost): string {
  return `container:${targetKey(host, '_daemon')}:unreachable`;
}

/** Turns a `docker.hosts[].url` into dockerode options. Validation of the scheme is the schema's job. */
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
  private readonly hosts: DockerHost[];
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private lastRunAt: Date | null = null;

  constructor(
    private readonly config: WatchcatConfigService,
    private readonly prisma: PrismaService,
    private readonly alerts: AlertsService,
  ) {
    const dockerHost = process.env.DOCKER_HOST?.trim();

    if (config.docker.hosts.length > 0) {
      if (dockerHost) {
        this.logger.warn(
          `DOCKER_HOST=${dockerHost} is set but docker.hosts is configured; ignoring it.`,
        );
      }
      this.hosts = config.docker.hosts.map((host) => this.configuredHost(host));
      return;
    }

    // Decide the precedence here rather than leaning on dockerode's: it only ignores an explicit
    // `socketPath` for tcp:// and ssh:// hosts, so a unix:// DOCKER_HOST would be silently lost.
    if (dockerHost) {
      // docker compose forwards the whole .env into this container, so a DOCKER_HOST meant for
      // the compose CLI on the host lands here too — and points at a socket that does not exist
      // inside the container. Always say which endpoint won.
      this.logger.warn(`DOCKER_HOST=${dockerHost} is set; docker.socketPath is ignored.`);
      this.hosts = [
        {
          name: LOCAL_HOST,
          docker: new Docker(),
          endpoint: dockerHost,
          endpointIsSocket: dockerHost.startsWith('unix://'),
          implicit: true,
        },
      ];
    } else {
      this.hosts = [
        {
          name: LOCAL_HOST,
          docker: new Docker({ socketPath: config.docker.socketPath }),
          endpoint: config.docker.socketPath,
          endpointIsSocket: true,
          implicit: true,
        },
      ];
    }
  }

  private configuredHost(host: DockerHostConfig): DockerHost {
    const { options, endpointIsSocket } = clientOptions(host.url);
    return {
      name: host.name,
      docker: new Docker(options),
      endpoint: host.url,
      endpointIsSocket,
      implicit: false,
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
      `Polling ${this.hosts.map((h) => `${h.name} (${h.endpoint})`).join(', ')} ` +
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

  private async pollHost(host: DockerHost): Promise<void> {
    try {
      const observations = await this.observe(host);
      await this.alerts.resolve(
        daemonFingerprint(host),
        `Reconnected to the Docker daemon at \`${host.endpoint}\`; ` +
          `${observations.length} watched container(s).`,
      );

      const seen = new Set<string>();
      for (const observation of observations) {
        seen.add(observation.name);
        await this.reconcile(observation);
      }
      await this.reconcileMissing(host, seen);
    } catch (error) {
      // A failed poll means we are blind, which is worse than any single unhealthy container.
      this.logger.error(`Docker poll failed for ${host.name} (${host.endpoint}): ${String(error)}`);
      // Raising the alert writes to SQLite, which is itself likely to fail when the host is
      // unhealthy enough to break the Docker poll. `poll()` is called as `void this.poll()`
      // from the interval, so letting that reject would kill the process.
      await this.raiseDaemonAlert(host, error).catch((cause) =>
        this.logger.error(`Could not record the Docker daemon alert: ${String(cause)}`),
      );
    }
  }

  private async raiseDaemonAlert(host: DockerHost, error: unknown): Promise<void> {
    const where = host.implicit ? '' : ` on ${host.name}`;
    await this.alerts.raise({
      kind: 'container',
      targetKey: targetKey(host, '_daemon'),
      severity: 'critical',
      title: `Cannot reach the Docker daemon${where}`,
      message:
        `watchcat could not talk to \`${host.endpoint}\`, so container ` +
        `health${where} is not being monitored right now.\nReason: ${String(error)}\n\n` +
        (host.endpointIsSocket
          ? 'Check that the socket is mounted into the watchcat container and readable.'
          : 'Check that the Docker host (or socket proxy) at that address is up and reachable.'),
      fingerprint: daemonFingerprint(host),
      state: 'unreachable',
    });
  }

  /**
   * Stops tracking containers the current config no longer covers.
   *
   * Config changes only arrive with a restart. Without this, a name added to `docker.exclude`
   * or a host removed from `docker.hosts` is dropped from the poll, so `reconcileMissing()`
   * flips it to "missing" and pages a critical alert; and `enabled: false` leaves every row and
   * open alert active forever.
   */
  private async pruneRemovedContainers(): Promise<void> {
    // No watchcat.yml means "running with defaults" — a mistake to fix, not a decision to forget
    // everything. Leave the stored state alone until the file is back.
    if (this.config.sourcePath === null) return;

    try {
      const { enabled } = this.config.docker;
      const hostsByName = new Map(this.hosts.map((host) => [host.name, host]));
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
      const daemons = this.hosts.map((host) => targetKey(host, '_daemon'));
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
    return name !== '' && matchesAny(name, include) && !matchesAny(name, exclude);
  }

  private async observe(host: DockerHost): Promise<Observation[]> {
    const { treatNoHealthcheckAsOk } = this.config.docker;
    const list = await host.docker.listContainers({ all: true });

    const watched = list.filter((info) =>
      this.isWatched((info.Names?.[0] ?? '').replace(/^\//, '')),
    );

    const observations: Observation[] = [];
    for (const info of watched) {
      // inspect() is the only source of Health.Status and RestartCount. One call per watched
      // container per poll is acceptable at on-prem container counts.
      const details = await host.docker.getContainer(info.Id).inspect();
      const name = details.Name.replace(/^\//, '');
      const state = details.State.Status;
      const health = details.State.Health?.Status ?? 'none';
      const startedAt = details.State.StartedAt ? new Date(details.State.StartedAt) : null;

      let ok = true;
      let reason: string | null = null;
      if (state !== 'running') {
        ok = false;
        reason = `container is ${state}`;
      } else if (health === 'unhealthy') {
        ok = false;
        reason = 'HEALTHCHECK reports unhealthy';
      } else if (health === 'none' && !treatNoHealthcheckAsOk) {
        ok = false;
        reason = 'no HEALTHCHECK defined';
      }

      observations.push({
        host,
        name,
        containerId: details.Id,
        image: details.Config.Image,
        state,
        health,
        startedAt: startedAt && !Number.isNaN(startedAt.getTime()) ? startedAt : null,
        restartCount: details.RestartCount ?? 0,
        ok,
        reason,
      });
    }

    return observations;
  }

  private async reconcile(observation: Observation): Promise<void> {
    const { host, name } = observation;
    const key = targetKey(host, name);
    const previous = await this.prisma.containerStatus.findUnique({
      where: { host_name: { host: host.name, name } },
    });

    const failStreak = observation.ok ? 0 : (previous?.failStreak ?? 0) + 1;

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
      await this.alerts.resolve(fingerprint, `\`${key}\` is running and healthy again (${after}).`);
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
      severity: observation.state === 'running' ? 'warning' : 'critical',
      title: `Container ${key}: ${observation.reason}`,
      message:
        `\`${key}\` (${observation.image}) — ${observation.reason}.\n` +
        `State: ${after} · restarts: ${observation.restartCount} · ` +
        `failed polls: ${failStreak}`,
      fingerprint,
      state: after,
    });
  }

  /** Alerts on containers we were watching on `host` that are no longer present there at all. */
  private async reconcileMissing(host: DockerHost, seen: Set<string>): Promise<void> {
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
          'Use "Forget" in the dashboard to stop tracking it.',
        fingerprint: `container:${key}:missing`,
        state: 'missing',
      });
    }
  }

  /** Stops tracking a container, so a deliberate removal stops alerting. */
  async forget(hostName: string, name: string): Promise<void> {
    const host = this.hosts.find((h) => h.name === hostName);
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
