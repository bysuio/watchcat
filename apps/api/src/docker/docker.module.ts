import { Module } from '@nestjs/common';
import { FailoverModule } from '../failover/failover.module.js';
import { DockerController } from './docker.controller.js';
import { DockerService } from './docker.service.js';

@Module({
  imports: [FailoverModule],
  controllers: [DockerController],
  providers: [DockerService],
  exports: [DockerService],
})
export class DockerModule {}
