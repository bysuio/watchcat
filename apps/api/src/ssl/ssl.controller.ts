import { Controller, Get, Post } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { SslService } from './ssl.service.js';

@Controller('api/ssl')
export class SslController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ssl: SslService,
  ) {}

  @Get()
  async list() {
    const items = await this.prisma.certStatus.findMany({ orderBy: [{ daysLeft: 'asc' }] });
    return { items, ...this.ssl.status };
  }

  @Post('check')
  async checkNow() {
    await this.ssl.runAll();
    return { ok: true, ...this.ssl.status };
  }
}
