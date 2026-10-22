import { Module } from '@nestjs/common';
import { DockerModule } from '../docker/docker.module.js';
import { FailoverModule } from '../failover/failover.module.js';
import { DiscordInteractionsService } from './discord-interactions.service.js';

@Module({
  imports: [DockerModule, FailoverModule],
  providers: [DiscordInteractionsService],
})
export class DiscordModule {}
