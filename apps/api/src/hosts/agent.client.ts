import { Injectable, Logger } from '@nestjs/common';
import {
  agentLogChunkSchema,
  agentSnapshotSchema,
  SUPPORTED_PROTOCOL_VERSION,
  type AgentLogChunk,
  type AgentSnapshot,
} from './snapshot.schema.js';
import type { ResolvedHost } from './host.types.js';

/**
 * How long a snapshot is reused.
 *
 * Container polling and resource polling run on separate intervals but read the same agent, so
 * they regularly ask within a second of each other. Serving both from one reading halves the
 * work on the agent — which inspects every container to build it — and costs nothing in
 * freshness: a reading a few seconds old is what a second HTTP round trip would have returned.
 */
const CACHE_TTL_MS = 5_000;

const REQUEST_TIMEOUT_MS = 10_000;

/** Log pages can be up to a megabyte, so they get longer than a snapshot does. */
const LOG_TIMEOUT_MS = 20_000;

interface CacheEntry {
  /** Stored as a promise so two callers racing produce one request, not two. */
  promise: Promise<AgentSnapshot>;
  at: number;
}

/**
 * Where the snapshot lives, relative to a configured `agentUrl`.
 *
 * Resolved as a *relative* reference against a base that always ends in `/`, so a path prefix
 * survives: an agent behind `nginx` at `https://app-a.example.com/watchcat-agent` is reached at
 * `.../watchcat-agent/v1/snapshot`. Passing a root-absolute `/v1/snapshot` to `new URL` would
 * drop the prefix and quietly ask the reverse proxy for a path it does not serve — a 404 that
 * looks like an agent problem and is not.
 */
export function snapshotUrl(agentUrl: string): URL {
  const base = agentUrl.endsWith('/') ? agentUrl : `${agentUrl}/`;
  return new URL('v1/snapshot', base);
}

/** `/v1/logs` on the same base, preserving any reverse-proxy path prefix. */
export function logsUrl(agentUrl: string, offset: number): URL {
  const base = agentUrl.endsWith('/') ? agentUrl : `${agentUrl}/`;
  const url = new URL('v1/logs', base);
  url.searchParams.set('offset', String(offset));
  return url;
}

export class AgentProtocolError extends Error {}

@Injectable()
export class AgentClient {
  private readonly logger = new Logger(AgentClient.name);
  private readonly cache = new Map<string, CacheEntry>();

  /**
   * Fetches a host's snapshot, reusing a reading taken within the last few seconds.
   *
   * A rejection is never cached past the in-flight window: a transient failure must not keep
   * answering for the whole TTL, or the recovery would be reported later than it happened.
   */
  async snapshot(host: ResolvedHost): Promise<AgentSnapshot> {
    if (host.transport.kind !== 'agent') {
      throw new Error(`Host ${host.name} has no agent to poll.`);
    }

    const cached = this.cache.get(host.name);
    if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.promise;

    const { agentUrl, token } = host.transport;
    const promise = this.request(agentUrl, token);
    this.cache.set(host.name, { promise, at: Date.now() });
    promise.catch(() => {
      if (this.cache.get(host.name)?.promise === promise) this.cache.delete(host.name);
    });

    return promise;
  }

  /**
   * Fetches access-log lines written since `offset`.
   *
   * Never cached: unlike a snapshot, each call consumes a different range, and serving a
   * repeat from cache would replay lines that were already counted.
   */
  async logs(host: ResolvedHost, offset: number): Promise<AgentLogChunk> {
    if (host.transport.kind !== 'agent') {
      throw new Error(`Host ${host.name} has no agent to poll.`);
    }
    const { agentUrl, token } = host.transport;
    const url = logsUrl(agentUrl, offset);

    const headers: Record<string, string> = { accept: 'application/json' };
    if (token) headers.authorization = `Bearer ${token}`;

    const response = await fetch(url, { headers, signal: AbortSignal.timeout(LOG_TIMEOUT_MS) });
    if (!response.ok) {
      throw new AgentProtocolError(`Agent at ${agentUrl} answered ${response.status} for logs`);
    }

    const parsed = agentLogChunkSchema.safeParse(await response.json());
    if (!parsed.success) {
      throw new AgentProtocolError(`Agent at ${agentUrl} sent an unreadable log chunk`);
    }
    return parsed.data;
  }

  /** Drops any cached reading for hosts that are no longer configured. */
  forget(hostNames: Set<string>): void {
    for (const name of this.cache.keys()) {
      if (!hostNames.has(name)) this.cache.delete(name);
    }
  }

  private async request(agentUrl: string, token: string | null): Promise<AgentSnapshot> {
    const url = snapshotUrl(agentUrl);
    const headers: Record<string, string> = { accept: 'application/json' };
    if (token) headers.authorization = `Bearer ${token}`;

    const response = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    if (!response.ok) {
      // 401 and 403 are configuration mistakes, not outages, and they are worth naming: an
      // operator staring at "connection failed" would go looking at the network instead.
      const hint =
        response.status === 401
          ? ' — the agent requires a token and none was sent (set `hosts[].token`).'
          : response.status === 403
            ? ' — the agent rejected the token (it does not match WATCHCAT_AGENT_TOKEN).'
            : '';
      throw new AgentProtocolError(`Agent at ${agentUrl} answered ${response.status}${hint}`);
    }

    const parsed = agentSnapshotSchema.safeParse(await response.json());
    if (!parsed.success) {
      const detail = parsed.error.issues
        .slice(0, 3)
        .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
        .join('; ');
      throw new AgentProtocolError(`Agent at ${agentUrl} sent an unreadable snapshot (${detail})`);
    }

    if (parsed.data.protocolVersion !== SUPPORTED_PROTOCOL_VERSION) {
      throw new AgentProtocolError(
        `Agent at ${agentUrl} speaks protocol ${parsed.data.protocolVersion}, this watchcat ` +
          `speaks ${SUPPORTED_PROTOCOL_VERSION}. Upgrade whichever is older.`,
      );
    }

    return parsed.data;
  }
}
