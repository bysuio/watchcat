import { Global, Module } from '@nestjs/common';
import { AgentClient } from './agent.client.js';
import { HostsService } from './hosts.service.js';

/**
 * Global because the host list is shared state that every per-machine watcher needs, and
 * duplicating it would let two of them disagree about which machines exist.
 */
@Global()
@Module({
  providers: [HostsService, AgentClient],
  exports: [HostsService, AgentClient],
})
export class HostsModule {}
