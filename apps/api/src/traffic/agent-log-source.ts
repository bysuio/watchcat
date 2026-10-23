import { Logger } from '@nestjs/common';
import type { AgentClient } from '../hosts/agent.client.js';
import type { ResolvedHost } from '../hosts/host.types.js';
import { describeError } from '../hosts/outage.js';

/**
 * How many pages to pull from one host per tick while it is behind.
 *
 * A host that has been unreachable for an hour has a backlog; fetching one megabyte per second
 * would take all day to catch up. A host that is merely busy catches up in a page or two. The
 * cap stops one very backed-up host from starving the others in the same tick.
 */
const MAX_PAGES_PER_TICK = 8;

export interface AgentLogSourceDeps {
  agents: AgentClient;
  /** Called once per complete log line, in file order, with the name of the host it came from. */
  onLine: (line: string, host: string) => void;
  pollMs?: number;
}

interface HostCursor {
  /** Byte offset to resume from. null until the first snapshot tells us where the file ends. */
  offset: number | null;
  failing: boolean;
}

/**
 * Pulls raw access-log lines from every agent that serves one.
 *
 * The agent hands over bytes and nothing else — parsing, target matching and alerting all stay
 * on this side, which is what lets one agent serve nginx, Apache or anything else that appends
 * to a file (docs/decisions/0003-agent-access-logs.md).
 */
export class AgentLogSource {
  private readonly logger = new Logger(AgentLogSource.name);
  private readonly cursors = new Map<string, HostCursor>();
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  private hosts: ResolvedHost[] = [];

  constructor(private readonly deps: AgentLogSourceDeps) {}

  /** Hosts currently served, for the status endpoint. */
  get following(): string[] {
    return [...this.cursors.entries()]
      .filter(([, cursor]) => cursor.offset !== null)
      .map(([name]) => name);
  }

  start(hosts: ResolvedHost[]): void {
    this.hosts = hosts.filter((host) => host.transport.kind === 'agent');
    if (this.hosts.length === 0) return;

    const pollMs = this.deps.pollMs ?? 5_000;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), pollMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      for (const host of this.hosts) {
        await this.pullHost(host).catch((error: unknown) => this.reportFailure(host, error));
      }
    } finally {
      this.ticking = false;
    }
  }

  private async pullHost(host: ResolvedHost): Promise<void> {
    const cursor = this.cursors.get(host.name) ?? { offset: null, failing: false };
    this.cursors.set(host.name, cursor);

    // Attach at the end of the file, never at the beginning. Replaying a log watchcat has
    // already counted would re-aggregate minutes that hold finished rows and overwrite them
    // with a partial reading. The local tailer skips to EOF for the same reason.
    if (cursor.offset === null) {
      const snapshot = await this.deps.agents.snapshot(host);
      const accessLog = snapshot.agent.accessLog;
      if (accessLog === null) return;
      cursor.offset = accessLog.size;
      this.logger.log(`Following ${accessLog.path} on ${host.name} from byte ${accessLog.size}.`);
    }

    for (let page = 0; page < MAX_PAGES_PER_TICK; page += 1) {
      const chunk = await this.deps.agents.logs(host, cursor.offset);
      if (!chunk.enabled) return;

      if (chunk.rotated) {
        this.logger.log(`Access log on ${host.name} rotated; following the new file.`);
      }
      if (chunk.skippedOversizedLine) {
        this.logger.warn(
          `Skipped an oversized line in the access log on ${host.name}; it exceeded the ` +
            'agent per-request cap and would otherwise block every line behind it.',
        );
      }

      for (const line of chunk.lines) this.deps.onLine(line, host.name);
      cursor.offset = chunk.nextOffset;

      if (cursor.failing) {
        cursor.failing = false;
        this.logger.log(`Reading the access log on ${host.name} again.`);
      }

      // Caught up, or the agent is holding back a line the writer has not finished.
      if (chunk.nextOffset >= chunk.size || chunk.lines.length === 0) return;
    }
  }

  private reportFailure(host: ResolvedHost, error: unknown): void {
    const cursor = this.cursors.get(host.name);
    // One line per outage, not one per tick: a host that is down for an hour would otherwise
    // write 720 identical lines and bury everything else.
    if (cursor?.failing) return;
    if (cursor) cursor.failing = true;
    this.logger.error(`Could not read the access log on ${host.name}: ${describeError(error)}`);
  }

  /** Drops cursors for hosts that are no longer configured. */
  retain(hostNames: Set<string>): void {
    for (const name of this.cursors.keys()) {
      if (!hostNames.has(name)) this.cursors.delete(name);
    }
  }
}
