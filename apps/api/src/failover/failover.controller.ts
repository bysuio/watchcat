import { Controller, Get } from '@nestjs/common';
import { FailoverService } from './failover.service.js';

@Controller('api/failover')
export class FailoverController {
  constructor(private readonly failover: FailoverService) {}

  @Get()
  status() {
    return this.failover.status;
  }
}
