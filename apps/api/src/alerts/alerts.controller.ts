import { Body, Controller, Delete, Get, Param, ParseIntPipe, Post, Query } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { AlertsService } from './alerts.service.js';

@Controller('api/alerts')
export class AlertsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly alerts: AlertsService,
  ) {}

  @Get()
  async list(@Query('limit') limit?: string) {
    const take = Math.min(Number(limit) || 50, 200);
    const [items, activeCount, resolvedCount] = await Promise.all([
      this.prisma.alert.findMany({ orderBy: { createdAt: 'desc' }, take }),
      this.prisma.alert.count({ where: { resolvedAt: null } }),
      this.prisma.alert.count({ where: { resolvedAt: { not: null } } }),
    ]);
    return { items, activeCount, resolvedCount, channels: this.alerts.channels };
  }

  @Post('test')
  async test() {
    return this.alerts.sendTest();
  }

  /** Silences an open alert for `minutes`, leaving the condition itself alone. */
  @Post(':id/mute')
  async mute(@Param('id', ParseIntPipe) id: number, @Body('minutes') minutes: number) {
    const alert = await this.alerts.mute(id, Number(minutes));
    return { ok: true, mutedUntil: alert.mutedUntil };
  }

  @Delete(':id/mute')
  async unmute(@Param('id', ParseIntPipe) id: number) {
    await this.alerts.unmute(id);
    return { ok: true };
  }

  // Declared before `:id` so "resolved" is not parsed as one.
  @Delete('resolved')
  async clearResolved() {
    return this.alerts.clearResolved();
  }

  @Delete(':id')
  async dismiss(@Param('id', ParseIntPipe) id: number) {
    await this.alerts.dismiss(id);
    return { ok: true };
  }
}
