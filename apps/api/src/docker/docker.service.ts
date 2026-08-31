import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import Docker from 'dockerode';
import { AlertsService } from '../alerts/alerts.service.js';
import { WatchcatConfigService } from '../config/config.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { matchesAny } from './glob.js';

const DAEMON_FINGERPRINT = 'container:_daemon:unreachable';

interface Observation {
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

@Injectable()
export class DockerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DockerService.name);
  private readonly docker: Docker;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private lastRunAt: Date | null = null;

  constructor(
    private readonly config: WatchcatConfigService,
    private readonly prisma: PrismaService,
    private readonly alerts: AlertsService,
  ) {
    this.docker = new Docker({ socketPath: config.docker.socketPath });
  }

  onModuleInit(): void {
    if (!this.config.docker.enabled) {
      this.logger.log('Docker monitoring disabled by config.');
      return;
    }

    const intervalMs = this.config.docker.intervalSeconds * 1_000;
    this.logger.log(
      `Polling ${this.config.docker.socketPath} every ${this.config.docker.intervalSeconds}s.`,
    );
    void this.poll();
    this.timer = setInterval(() => void this.poll(), intervalMs);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  get status() {
    return { running: this.running, lastRunAt: this.lastRunAt };
  }

  async poll(): Promise<void> {
    if (this.running) return;
    this.running = true;

    try {
      const observations = await this.observe();
      await this.alerts.resolve(
        DAEMON_FINGERPRINT,
        `Reconnected to the Docker daemon; ${observations.length} watched container(s).`,
      );

      const seen = new Set<string>();
      for (const observation of observations) {
        seen.add(observation.name);
        await this.reconcile(observation);
      }
      await this.reconcileMissing(seen);

      this.lastRunAt = new Date();
    } catch (error) {
      // A failed poll means we are blind, which is worse than any single unhealthy container.
      this.logger.error(`Docker poll failed: ${String(error)}`);
      // Raising the alert writes to SQLite, which is itself likely to fail when the host is
      // unhealthy enough to break the Docker poll. `poll()` is called as `void this.poll()`
      // from the interval, so letting that reject would kill the process.
      await this.raiseDaemonAlert(error).catch((cause) =>
        this.logger.error(`Could not record the Docker daemon alert: ${String(cause)}`),
      );
    } finally {
      this.running = false;
    }
  }

  private async raiseDaemonAlert(error: unknown): Promise<void> {
    await this.alerts.raise({
      kind: 'container',
      targetKey: '_daemon',
      severity: 'critical',
      title: 'Cannot reach the Docker daemon',
      message:
        `watchcat could not talk to \`${this.config.docker.socketPath}\`, so container ` +
        `health is not being monitored right now.\nReason: ${String(error)}\n\n` +
        'Check that the socket is mounted into the watchcat container and readable.',
      fingerprint: DAEMON_FINGERPRINT,
      state: 'unreachable',
    });
  }

  private async observe(): Promise<Observation[]> {
    const { include, exclude, treatNoHealthcheckAsOk } = this.config.docker;
    const list = await this.docker.listContainers({ all: true });

    const watched = list.filter((info) => {
      const name = (info.Names?.[0] ?? '').replace(/^\//, '');
      return name !== '' && matchesAny(name, include) && !matchesAny(name, exclude);
    });

    const observations: Observation[] = [];
    for (const info of watched) {
      // inspect() is the only source of Health.Status and RestartCount. One call per watched
      // container per poll is acceptable at on-prem container counts.
      const details = await this.docker.getContainer(info.Id).inspect();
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
    const previous = await this.prisma.containerStatus.findUnique({
      where: { name: observation.name },
    });

    const failStreak = observation.ok ? 0 : (previous?.failStreak ?? 0) + 1;

    await this.prisma.containerStatus.upsert({
      where: { name: observation.name },
      create: {
        name: observation.name,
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
          containerId: observation.containerId,
          name: observation.name,
          from: before,
          to: after,
        },
      });
    }

    const fingerprint = `container:${observation.name}:unhealthy`;

    // A container observed at all is by definition not missing any more. Recreating a container
    // (`docker compose up --force-recreate`) can be caught mid-swap by a poll, and without this
    // the "has disappeared" alert would stay critical forever while the grid shows it healthy.
    await this.alerts.resolve(
      `container:${observation.name}:missing`,
      `\`${observation.name}\` is present again (${after}).`,
    );

    if (observation.ok) {
      await this.alerts.resolve(
        fingerprint,
        `\`${observation.name}\` is running and healthy again (${after}).`,
      );
      return;
    }

    // Ride out the restart window: a container that is briefly down between polls is noise.
    if (failStreak < this.config.docker.failuresBeforeAlert) {
      this.logger.warn(
        `${observation.name}: ${observation.reason} (${failStreak}/${this.config.docker.failuresBeforeAlert})`,
      );
      return;
    }

    await this.alerts.raise({
      kind: 'container',
      targetKey: observation.name,
      severity: observation.state === 'running' ? 'warning' : 'critical',
      title: `Container ${observation.name}: ${observation.reason}`,
      message:
        `\`${observation.name}\` (${observation.image}) — ${observation.reason}.\n` +
        `State: ${after} · restarts: ${observation.restartCount} · ` +
        `failed polls: ${failStreak}`,
      fingerprint,
      state: after,
    });
  }

  /** Alerts on containers we were watching that are no longer present on the host at all. */
  private async reconcileMissing(seen: Set<string>): Promise<void> {
    const known = await this.prisma.containerStatus.findMany();

    for (const container of known) {
      if (seen.has(container.name)) continue;
      if (container.state === 'missing') continue;

      await this.prisma.containerStatus.update({
        where: { name: container.name },
        data: { state: 'missing', health: 'none', ok: false, checkedAt: new Date() },
      });
      await this.prisma.containerEvent.create({
        data: {
          containerId: container.containerId,
          name: container.name,
          from: `${container.state}/${container.health}`,
          to: 'missing',
        },
      });

      await this.alerts.raise({
        kind: 'container',
        targetKey: container.name,
        severity: 'critical',
        title: `Container ${container.name} has disappeared`,
        message:
          `\`${container.name}\` was being watched but no longer exists on this host.\n` +
          'It was removed, renamed, or excluded by config. ' +
          'Use "Forget" in the dashboard to stop tracking it.',
        fingerprint: `container:${container.name}:missing`,
        state: 'missing',
      });
    }
  }

  /** Stops tracking a container, so a deliberate removal stops alerting. */
  async forget(name: string): Promise<void> {
    await this.alerts.resolve(`container:${name}:missing`, 'No longer tracked.');
    await this.alerts.resolve(`container:${name}:unhealthy`, 'No longer tracked.');
    await this.prisma.containerStatus.deleteMany({ where: { name } });
  }
}
