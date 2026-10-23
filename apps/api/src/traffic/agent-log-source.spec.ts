import { describe, expect, it, vi } from 'vitest';
import type { AgentClient } from '../hosts/agent.client.js';
import type { ResolvedHost } from '../hosts/host.types.js';
import type { AgentLogChunk, AgentSnapshot } from '../hosts/snapshot.schema.js';
import { AgentLogSource } from './agent-log-source.js';

function agentHost(name = 'app-a'): ResolvedHost {
  return {
    name,
    transport: { kind: 'agent', agentUrl: `http://${name}:9797`, token: 't' },
    endpoint: `http://${name}:9797`,
    implicit: false,
  };
}

function dockerHost(name = 'legacy'): ResolvedHost {
  return {
    name,
    transport: { kind: 'docker', url: 'tcp://legacy:2375' },
    endpoint: 'tcp://legacy:2375',
    implicit: false,
  };
}

/** An agent whose log file holds `content`, served a page at a time. */
function fakeAgent(options: { size: number; pages?: AgentLogChunk[]; snapshotSize?: number }) {
  const pages = [...(options.pages ?? [])];
  const requestedOffsets: number[] = [];

  const snapshot = vi.fn(
    async (): Promise<AgentSnapshot> =>
      ({
        agent: {
          version: '0.1.0',
          startedAt: 'x',
          accessLog: {
            path: '/var/log/nginx/access.log',
            size: options.snapshotSize ?? options.size,
          },
        },
      }) as AgentSnapshot,
  );

  const logs = vi.fn(async (_host: ResolvedHost, offset: number): Promise<AgentLogChunk> => {
    requestedOffsets.push(offset);
    return (
      pages.shift() ?? {
        enabled: true,
        path: '/var/log/nginx/access.log',
        offset,
        nextOffset: offset,
        size: offset,
        lines: [],
        rotated: false,
        skippedOversizedLine: false,
      }
    );
  });

  return { agents: { snapshot, logs } as unknown as AgentClient, requestedOffsets, snapshot, logs };
}

function page(over: Partial<Extract<AgentLogChunk, { enabled: true }>>): AgentLogChunk {
  return {
    enabled: true,
    path: '/var/log/nginx/access.log',
    offset: 0,
    nextOffset: 0,
    size: 0,
    lines: [],
    rotated: false,
    skippedOversizedLine: false,
    ...over,
  };
}

/** Runs one tick without starting a timer. */
async function tickOnce(source: AgentLogSource, hosts: ResolvedHost[]): Promise<void> {
  (source as unknown as { hosts: ResolvedHost[] }).hosts = hosts.filter(
    (h) => h.transport.kind === 'agent',
  );
  await (source as unknown as { tick(): Promise<void> }).tick();
}

describe('AgentLogSource', () => {
  it('attaches at the end of the file, not at the beginning', async () => {
    // Replaying a log watchcat already counted would overwrite finished minute rows with a
    // partial reading. The local tailer skips to EOF for the same reason.
    const fake = fakeAgent({ size: 5_000 });
    const lines: string[] = [];
    const source = new AgentLogSource({ agents: fake.agents, onLine: (l) => lines.push(l) });

    await tickOnce(source, [agentHost()]);

    expect(fake.requestedOffsets[0]).toBe(5_000);
    expect(lines).toEqual([]);
  });

  it('feeds lines in file order and advances across ticks', async () => {
    const fake = fakeAgent({
      size: 0,
      snapshotSize: 0,
      pages: [
        page({ offset: 0, nextOffset: 10, size: 10, lines: ['one', 'two'] }),
        page({ offset: 10, nextOffset: 20, size: 20, lines: ['three'] }),
      ],
    });
    const lines: string[] = [];
    const source = new AgentLogSource({
      agents: fake.agents,
      onLine: (l, host) => lines.push(`${host}:${l}`),
    });

    await tickOnce(source, [agentHost()]);
    await tickOnce(source, [agentHost()]);

    // Tagged with the host, so traffic can be told apart per machine.
    expect(lines).toEqual(['app-a:one', 'app-a:two', 'app-a:three']);
    expect(fake.requestedOffsets).toEqual([0, 10]);
  });

  it('keeps paging within one tick while the host is behind', async () => {
    const fake = fakeAgent({
      size: 0,
      snapshotSize: 0,
      pages: [
        page({ offset: 0, nextOffset: 10, size: 30, lines: ['a'] }),
        page({ offset: 10, nextOffset: 20, size: 30, lines: ['b'] }),
        page({ offset: 20, nextOffset: 30, size: 30, lines: ['c'] }),
      ],
    });
    const lines: string[] = [];
    const source = new AgentLogSource({ agents: fake.agents, onLine: (l) => lines.push(l) });

    await tickOnce(source, [agentHost()]);

    // One tick drained the backlog rather than taking three.
    expect(lines).toEqual(['a', 'b', 'c']);
  });

  it('stops paging once caught up', async () => {
    const fake = fakeAgent({
      size: 0,
      snapshotSize: 0,
      pages: [page({ offset: 0, nextOffset: 10, size: 10, lines: ['a'] })],
    });
    const source = new AgentLogSource({ agents: fake.agents, onLine: () => {} });

    await tickOnce(source, [agentHost()]);

    expect(fake.logs).toHaveBeenCalledTimes(1);
  });

  it('stops paging when the agent holds back an unfinished line', async () => {
    // nextOffset < size but no lines: the writer is mid-line. Looping would spin.
    const fake = fakeAgent({
      size: 0,
      snapshotSize: 0,
      pages: [page({ offset: 0, nextOffset: 0, size: 40, lines: [] })],
    });
    const source = new AgentLogSource({ agents: fake.agents, onLine: () => {} });

    await tickOnce(source, [agentHost()]);

    expect(fake.logs).toHaveBeenCalledTimes(1);
  });

  it('caps how many pages one host may take in a tick', async () => {
    const fake = fakeAgent({
      size: 0,
      snapshotSize: 0,
      pages: Array.from({ length: 20 }, (_, i) =>
        page({ offset: i * 10, nextOffset: (i + 1) * 10, size: 1_000, lines: [`line-${i}`] }),
      ),
    });
    const source = new AgentLogSource({ agents: fake.agents, onLine: () => {} });

    await tickOnce(source, [agentHost()]);

    // A host an hour behind must not starve the others in the same tick.
    expect(fake.logs).toHaveBeenCalledTimes(8);
  });

  it('ignores a host whose agent serves no log', async () => {
    const snapshot = vi.fn(
      async () =>
        ({ agent: { version: '0.1.0', startedAt: 'x', accessLog: null } }) as AgentSnapshot,
    );
    const logs = vi.fn();
    const source = new AgentLogSource({
      agents: { snapshot, logs } as unknown as AgentClient,
      onLine: () => {},
    });

    await tickOnce(source, [agentHost()]);

    expect(logs).not.toHaveBeenCalled();
    expect(source.following).toEqual([]);
  });

  it('never polls a host that is not reached through an agent', async () => {
    const fake = fakeAgent({ size: 0 });
    const source = new AgentLogSource({ agents: fake.agents, onLine: () => {} });

    source.start([dockerHost()]);

    expect(fake.snapshot).not.toHaveBeenCalled();
    source.stop();
  });

  it('reports a failing host once, not on every tick', async () => {
    const snapshot = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    });
    const source = new AgentLogSource({
      agents: { snapshot, logs: vi.fn() } as unknown as AgentClient,
      onLine: () => {},
    });
    const errors = vi
      .spyOn((source as unknown as { logger: { error: (m: string) => void } }).logger, 'error')
      .mockImplementation(() => {});

    await tickOnce(source, [agentHost()]);
    await tickOnce(source, [agentHost()]);
    await tickOnce(source, [agentHost()]);

    // A host down for an hour would otherwise write 720 identical lines.
    expect(errors).toHaveBeenCalledTimes(1);
  });

  it('forgets cursors for hosts dropped from config', async () => {
    const fake = fakeAgent({ size: 100 });
    const source = new AgentLogSource({ agents: fake.agents, onLine: () => {} });

    await tickOnce(source, [agentHost('app-a')]);
    expect(source.following).toEqual(['app-a']);

    source.retain(new Set(['other']));
    expect(source.following).toEqual([]);
  });
});
