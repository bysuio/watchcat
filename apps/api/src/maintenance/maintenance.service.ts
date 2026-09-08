import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { WatchcatConfigService } from '../config/config.service.js';
import { DockerService } from '../docker/docker.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { HISTORY_RETENTION_DAYS } from './retention.js';

const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
const DAY_MS = 86_400_000;

@Injectable()
export class MaintenanceService implements OnModuleInit {
  private readonly logger = new Logger(MaintenanceService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: WatchcatConfigService,
    private readonly docker: DockerService,
  ) {}

  onModuleInit(): void {
    void this.prune();
    setInterval(() => void this.prune(), SIX_HOURS_MS).unref();
  }

  /** Keeps the SQLite file bounded. Without this it grows forever at ~1 row/minute/target. */
  async prune(): Promise<void> {
    try {
      const trafficCutoff = new Date(Date.now() - this.config.traffic.retentionDays * DAY_MS);
      const metricCutoff = new Date(Date.now() - this.config.system.retentionDays * DAY_MS);
      const historyCutoff = new Date(Date.now() - HISTORY_RETENTION_DAYS * DAY_MS);

      const [buckets, metrics, events, alerts, missing] = await Promise.all([
        this.prisma.trafficBucket.deleteMany({ where: { bucketStart: { lt: trafficCutoff } } }),
        this.prisma.hostMetric.deleteMany({ where: { at: { lt: metricCutoff } } }),
        this.prisma.containerEvent.deleteMany({ where: { createdAt: { lt: historyCutoff } } }),
        this.prisma.alert.deleteMany({
          where: { createdAt: { lt: historyCutoff }, resolvedAt: { not: null } },
        }),
        this.docker.forgetMissingBefore(historyCutoff),
      ]);

      const removed = buckets.count + metrics.count + events.count + alerts.count + missing;
      if (removed > 0) {
        this.logger.log(
          `Pruned ${buckets.count} traffic bucket(s), ${metrics.count} resource sample(s), ` +
            `${events.count} event(s), ${alerts.count} resolved alert(s), ` +
            `${missing} long-missing container(s).`,
        );
      }
    } catch (error) {
      this.logger.error(`Prune failed: ${String(error)}`);
    }
  }
}
