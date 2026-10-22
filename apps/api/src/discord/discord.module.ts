import { Module } from '@nestjs/common';
import { DockerModule } from '../docker/docker.module.js';
import { DiscordInteractionsService } from './discord-interactions.service.js';

@Module({
  imports: [DockerModule],
  providers: [DiscordInteractionsService],
})
export class DiscordModule {}
