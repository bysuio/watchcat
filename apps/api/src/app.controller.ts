import { Controller, Get } from '@nestjs/common';
import { AlertsService } from './alerts/alerts.service.js';
import { WatchcatConfigService } from './config/config.service.js';
import { PrismaService } from './prisma/prisma.service.js';
import { TrafficService } from './traffic/traffic.service.js';

const FIVE_MINUTES_MS = 5 * 60_000;

@Controller('api')
export class AppController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: WatchcatConfigService,
    private readonly alerts: AlertsService,
    private readonly traffic: TrafficService,
  ) {}

  @Get('health')
  health() {
    return { status: 'ok', uptimeSeconds: Math.round(process.uptime()) };
  }

  /** Everything the dashboard needs for its header, in one request. */
  @Get('overview')
  async overview() {
    const [certs, containers, hostStates, hostDisks, activeAlerts, recentAlerts, recentTraffic] =
      await Promise.all([
      this.prisma.certStatus.findMany({ orderBy: { daysLeft: 'asc' } }),
      this.prisma.containerStatus.findMany(),
      this.prisma.hostStatus.findMany(),
      this.prisma.hostDisk.findMany({ orderBy: { percent: 'desc' }, take: 1 }),
      this.prisma.alert.findMany({ where: { resolvedAt: null } }),
      this.prisma.alert.findMany({ orderBy: { createdAt: 'desc' }, take: 5 }),
      this.prisma.trafficBucket.aggregate({
        _sum: { requests: true, s5xx: true },
        where: { bucketStart: { gte: new Date(Date.now() - FIVE_MINUTES_MS) } },
      }),
    ]);

    const soonest = certs.find((cert) => cert.daysLeft !== null) ?? null;
    const fullest = hostDisks[0] ?? null;
    // The busiest host is what the tile shows: one number for a fleet has to be the worst one,
    // or a single struggling machine disappears into an average.
    const peak = (pick: (host: (typeof hostStates)[number]) => number | null): number | null =>
      hostStates.reduce<number | null>((worst, host) => {
        const value = pick(host);
        return value === null ? worst : worst === null ? value : Math.max(worst, value);
      }, null);

    return {
      ssl: {
        enabled: this.config.ssl.enabled,
        total: certs.length,
        expiringSoon: certs.filter(
          (c) => c.daysLeft !== null && c.daysLeft <= Math.max(...this.config.ssl.warnDays, 0),
        ).length,
        failing: certs.filter((c) => !c.ok).length,
        soonest: soonest && { host: soonest.host, daysLeft: soonest.daysLeft },
      },
      containers: {
        enabled: this.config.docker.enabled,
        total: containers.length,
        ok: containers.filter((c) => c.ok).length,
        failing: containers.filter((c) => !c.ok).length,
      },
      system: {
        enabled: this.config.system.enabled,
        total: hostStates.length,
        failing: hostStates.filter((host) => !host.ok).length,
        cpuPercent: peak((host) => host.cpuPercent),
        memoryPercent: peak((host) => host.memoryPercent),
        fullestDisk: fullest && {
          host: fullest.host,
          path: fullest.path,
          percent: fullest.percent,
          availableBytes: fullest.availableBytes,
        },
      },
      traffic: {
        ...this.traffic.status,
        requestsLast5m: recentTraffic._sum.requests ?? 0,
        errorsLast5m: recentTraffic._sum.s5xx ?? 0,
      },
      alerts: {
        active: activeAlerts.length,
        critical: activeAlerts.filter((a) => a.severity === 'critical').length,
        warning: activeAlerts.filter((a) => a.severity === 'warning').length,
        recent: recentAlerts,
        channels: this.alerts.channels,
      },
      config: { path: this.config.sourcePath, loadedAt: this.config.loadedAt },
    };
  }
}
