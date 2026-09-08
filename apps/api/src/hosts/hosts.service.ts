import { Injectable, Logger } from '@nestjs/common';
import { WatchcatConfigService } from '../config/config.service.js';
import type { ResolvedHost } from './host.types.js';
import { resolveHosts } from './resolve.js';

/**
 * The one list of machines watchcat watches.
 *
 * Container health and host resources are different questions about the same set of machines,
 * so they resolve that set once, here, rather than each keeping its own idea of it.
 */
@Injectable()
export class HostsService {
  private readonly logger = new Logger(HostsService.name);
  readonly hosts: ResolvedHost[];

  constructor(config: WatchcatConfigService) {
    const { hosts, warnings } = resolveHosts(config.config);
    this.hosts = hosts;
    for (const warning of warnings) this.logger.warn(warning);
  }

  get names(): Set<string> {
    return new Set(this.hosts.map((host) => host.name));
  }

  byName(name: string): ResolvedHost | undefined {
    return this.hosts.find((host) => host.name === name);
  }

  /** Hosts that can report CPU, memory and disk — that is, the ones running an agent. */
  get resourceHosts(): ResolvedHost[] {
    return this.hosts.filter(
      (host) => host.transport.kind === 'agent' || host.transport.kind === 'local',
    );
  }
}
