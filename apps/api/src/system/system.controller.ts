import { Controller, Get, Post, Query } from '@nestjs/common';
import { WatchcatConfigService } from '../config/config.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { SystemService } from './system.service.js';

const MAX_HISTORY_MINUTES = 7 * 24 * 60;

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

  /** The series behind the dashboard charts. */
  @Get('history')
  async history(@Query('minutes') minutes?: string) {
    const window = Math.min(Math.max(Number(minutes) || 180, 5), MAX_HISTORY_MINUTES);
    return {
      minutes: window,
      items: await this.prisma.hostMetric.findMany({
        where: { at: { gte: new Date(Date.now() - window * 60_000) } },
        orderBy: { at: 'asc' },
      }),
    };
  }

  @Post('poll')
  async pollNow() {
    await this.system.poll();
    return { ok: true, ...this.system.status };
  }
}
