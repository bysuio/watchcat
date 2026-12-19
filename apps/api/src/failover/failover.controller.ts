import { Controller, Get, Param, Post } from '@nestjs/common';
import { FailoverService } from './failover.service.js';

@Controller('api/failover')
export class FailoverController {
  constructor(private readonly failover: FailoverService) {}

  @Get()
  status() {
    return this.failover.status;
  }

  /** The dashboard's "Switch to DR". `message` says what happened, refusals included. */
  @Post(':record/switch')
  async switchToDr(@Param('record') record: string) {
    return { message: await this.failover.switchToDr(record, 'switched from the dashboard') };
  }

  /** The dashboard's "Fail back". Refused while the primary does not look healthy. */
  @Post(':record/fail-back')
  async failBack(@Param('record') record: string) {
    return { message: await this.failover.failBack(record) };
  }
}
