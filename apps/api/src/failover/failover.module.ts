import { Module } from '@nestjs/common';
import { FailoverService } from './failover.service.js';

@Module({
  providers: [FailoverService],
  exports: [FailoverService],
})
export class FailoverModule {}
