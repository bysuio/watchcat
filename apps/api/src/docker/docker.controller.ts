import { Controller, Delete, Get, Param, Post, Query } from '@nestjs/common';
import { parseTimeRange } from '../common/time-range.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { DockerService } from './docker.service.js';

@Controller('api/containers')
export class DockerController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly docker: DockerService,
  ) {}

  @Get()
  async list() {
    const items = await this.prisma.containerStatus.findMany({
      orderBy: [{ host: 'asc' }, { name: 'asc' }],
    });
    return { items, ...this.docker.status };
  }

  /** State transitions, newest first. `?from=&to=` narrows them to one window. */
  @Get('events')
  async events(
    @Query('limit') limit?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    const take = Math.min(Number(limit) || 30, 200);
    const range = parseTimeRange(from, to);
    return {
      items: await this.prisma.containerEvent.findMany({
        where: range ? { createdAt: { gte: range.from, lte: range.to } } : undefined,
        orderBy: { createdAt: 'desc' },
        take,
      }),
    };
  }

  @Post('poll')
  async pollNow() {
    await this.docker.poll();
    return { ok: true, ...this.docker.status };
  }

  @Delete(':host/:name')
  async forget(@Param('host') host: string, @Param('name') name: string) {
    await this.docker.forget(host, name);
    return { ok: true };
  }
}
