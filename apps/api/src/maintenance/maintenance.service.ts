import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { WatchcatConfigService } from '../config/config.service.js';
import { PrismaService } from '../prisma/prisma.service.js';

const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
const DAY_MS = 86_400_000;
/** Container events and resolved alerts are history, not metrics; a fixed window is enough. */
const HISTORY_RETENTION_DAYS = 90;

@Injectable()
export class MaintenanceService implements OnModuleInit {
  private readonly logger = new Logger(MaintenanceService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: WatchcatConfigService,
  ) {}

  onModuleInit(): void {
    void this.prune();
    setInterval(() => void this.prune(), SIX_HOURS_MS).unref();
  }

  /** Keeps the SQLite file bounded. Without this it grows forever at ~1 row/minute/target. */
  async prune(): Promise<void> {
    try {
      const trafficCutoff = new Date(Date.now() - this.config.traffic.retentionDays * DAY_MS);
      const historyCutoff = new Date(Date.now() - HISTORY_RETENTION_DAYS * DAY_MS);

      const [buckets, events, alerts] = await Promise.all([
        this.prisma.trafficBucket.deleteMany({ where: { bucketStart: { lt: trafficCutoff } } }),
        this.prisma.containerEvent.deleteMany({ where: { createdAt: { lt: historyCutoff } } }),
        this.prisma.alert.deleteMany({
          where: { createdAt: { lt: historyCutoff }, resolvedAt: { not: null } },
        }),
      ]);

      const removed = buckets.count + events.count + alerts.count;
      if (removed > 0) {
        this.logger.log(
          `Pruned ${buckets.count} traffic bucket(s), ${events.count} event(s), ` +
            `${alerts.count} resolved alert(s).`,
        );
      }
    } catch (error) {
      this.logger.error(`Prune failed: ${String(error)}`);
    }
  }
}
