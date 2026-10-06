import { Controller, Get, Post, Query } from '@nestjs/common';
import { parseTimeRange, spanMinutes, stepMinutesFor } from '../common/time-range.js';
import { WatchcatConfigService } from '../config/config.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { downsampleMetrics } from './downsample.js';
import { SystemService } from './system.service.js';

const MAX_HISTORY_MINUTES = 7 * 24 * 60;
/** Points per host the history endpoint will return; longer ranges are bucketed down to it. */
const MAX_POINTS = 240;

@Controller('api/system')
export class SystemController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: WatchcatConfigService,
    private readonly system: SystemService,
  ) {}

  /** Latest reading per host, with each host's filesystems attached. */
  @Get()
  async list() {
    const [hosts, disks] = await Promise.all([
      this.prisma.hostStatus.findMany({ orderBy: { host: 'asc' } }),
      this.prisma.hostDisk.findMany({ orderBy: [{ host: 'asc' }, { path: 'asc' }] }),
    ]);

    const { cpu, memory, disk } = this.config.system;
    return {
      items: hosts.map((host) => ({
        ...host,
        disks: disks.filter((disk) => disk.host === host.host),
      })),
      // Sent so the dashboard colours a reading at exactly the point an alert would fire.
      // Deriving its own bands would let the UI say "fine" about something already paging.
      thresholds: {
        cpu: { warnPercent: cpu.warnPercent, criticalPercent: cpu.criticalPercent },
        memory: { warnPercent: memory.warnPercent, criticalPercent: memory.criticalPercent },
        disk: { warnPercent: disk.warnPercent, criticalPercent: disk.criticalPercent },
      },
      ...this.system.status,
    };
  }

  /**
   * The series behind the dashboard charts: `?minutes=` for the rolling window, `?from=&to=`
   * for an explicit one.
   */
  @Get('history')
  async history(
    @Query('minutes') minutes?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    const range = parseTimeRange(from, to);
    const window = range
      ? spanMinutes(range)
      : Math.min(Math.max(Number(minutes) || 180, 5), MAX_HISTORY_MINUTES);
    const start = range ? range.from : new Date(Date.now() - window * 60_000);
    const end = range ? range.to : new Date();

    const rows = await this.prisma.hostMetric.findMany({
      where: { at: { gte: start, lte: end } },
      orderBy: { at: 'asc' },
    });

    const step = stepMinutesFor(window, MAX_POINTS);
    return {
      minutes: window,
      stepMinutes: step,
      from: start.toISOString(),
      to: end.toISOString(),
      items: downsampleMetrics(rows, step),
    };
  }

  @Post('poll')
  async pollNow() {
    await this.system.poll();
    return { ok: true, ...this.system.status };
  }
}
