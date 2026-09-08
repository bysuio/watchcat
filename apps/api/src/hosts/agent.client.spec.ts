import { describe, expect, it } from 'vitest';
import { snapshotUrl } from './agent.client.js';

describe('snapshotUrl', () => {
  it('appends the route to a bare origin', () => {
    expect(snapshotUrl('http://10.0.0.11:9797').toString()).toBe(
      'http://10.0.0.11:9797/v1/snapshot',
    );
  });

  it('keeps a path prefix, so an agent behind a reverse proxy is reachable', () => {
    // The bug this pins: `new URL('/v1/snapshot', base)` drops `/watchcat-agent` and asks nginx
    // for a path it does not serve — a 404 that reads like the agent is broken.
    expect(snapshotUrl('https://app-a.example.com/watchcat-agent').toString()).toBe(
      'https://app-a.example.com/watchcat-agent/v1/snapshot',
    );
  });

  it('does not double the slash when the prefix already ends in one', () => {
    expect(snapshotUrl('https://app-a.example.com/watchcat-agent/').toString()).toBe(
      'https://app-a.example.com/watchcat-agent/v1/snapshot',
    );
  });

  it('keeps a nested prefix', () => {
    expect(snapshotUrl('https://example.com/internal/agents/app-a').toString()).toBe(
      'https://example.com/internal/agents/app-a/v1/snapshot',
    );
  });

  it('keeps a non-default port alongside a prefix', () => {
    expect(snapshotUrl('https://example.com:8443/agent').toString()).toBe(
      'https://example.com:8443/agent/v1/snapshot',
    );
  });
});
