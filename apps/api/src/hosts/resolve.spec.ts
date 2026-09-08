import { describe, expect, it } from 'vitest';
import { watchcatConfigSchema } from '../config/config.schema.js';
import { LOCAL_HOST, resolveHosts } from './resolve.js';

function config(raw: Record<string, unknown>) {
  return watchcatConfigSchema.parse(raw);
}

describe('resolveHosts', () => {
  it('derives one implicit local host when nothing is configured', () => {
    const { hosts } = resolveHosts(config({}), {});
    expect(hosts).toHaveLength(1);
    expect(hosts[0]).toMatchObject({
      name: LOCAL_HOST,
      implicit: true,
      endpoint: '/var/run/docker.sock',
    });
    expect(hosts[0]?.transport).toEqual({
      kind: 'local',
      dockerUrl: null,
      dockerSocketPath: '/var/run/docker.sock',
    });
  });

  it('keeps honouring docker.hosts from before the top-level list existed', () => {
    const { hosts } = resolveHosts(
      config({ docker: { hosts: [{ name: 'app-1', url: 'tcp://10.0.0.11:2375' }] } }),
      {},
    );
    expect(hosts).toEqual([
      {
        name: 'app-1',
        transport: { kind: 'docker', url: 'tcp://10.0.0.11:2375' },
        endpoint: 'tcp://10.0.0.11:2375',
        implicit: false,
      },
    ]);
  });

  it('reads an agent host from the top-level list', () => {
    const { hosts } = resolveHosts(
      config({ hosts: [{ name: 'app-a', agentUrl: 'http://10.0.0.11:9797', token: 'secret' }] }),
      {},
    );
    expect(hosts[0]?.transport).toEqual({
      kind: 'agent',
      agentUrl: 'http://10.0.0.11:9797',
      token: 'secret',
    });
  });

  it('treats a host with neither transport as this machine, read directly', () => {
    const { hosts } = resolveHosts(config({ hosts: [{ name: 'watchcat-box' }] }), {});
    expect(hosts[0]?.transport.kind).toBe('local');
  });

  it('never marks an explicit host implicit, so its containers stay prefixed', () => {
    const { hosts } = resolveHosts(config({ hosts: [{ name: LOCAL_HOST }] }), {});
    expect(hosts[0]?.implicit).toBe(false);
  });

  it('lets the top-level list win over docker.hosts, and says so', () => {
    const { hosts, warnings } = resolveHosts(
      config({
        hosts: [{ name: 'app-a', agentUrl: 'http://10.0.0.11:9797' }],
        docker: { hosts: [{ name: 'old', url: 'tcp://10.0.0.99:2375' }] },
      }),
      {},
    );
    expect(hosts.map((h) => h.name)).toEqual(['app-a']);
    expect(warnings.join(' ')).toMatch(/docker\.hosts` is ignored/);
  });

  it('lets DOCKER_HOST win for the implicit host, and says so', () => {
    const { hosts, warnings } = resolveHosts(config({}), {
      DOCKER_HOST: 'tcp://127.0.0.1:2375',
    });
    expect(hosts[0]?.endpoint).toBe('tcp://127.0.0.1:2375');
    expect(warnings.join(' ')).toMatch(/docker\.socketPath is ignored/);
  });

  it('ignores DOCKER_HOST once hosts are configured, and says so', () => {
    const { hosts, warnings } = resolveHosts(
      config({ hosts: [{ name: 'app-a', agentUrl: 'http://10.0.0.11:9797' }] }),
      { DOCKER_HOST: 'tcp://127.0.0.1:2375' },
    );
    expect(hosts[0]?.endpoint).toBe('http://10.0.0.11:9797');
    expect(warnings.join(' ')).toMatch(/ignoring it/);
  });

  it('treats an empty DOCKER_HOST as unset', () => {
    const { hosts, warnings } = resolveHosts(config({}), { DOCKER_HOST: '   ' });
    expect(hosts[0]?.endpoint).toBe('/var/run/docker.sock');
    expect(warnings).toEqual([]);
  });
});

describe('host config validation', () => {
  it('refuses a host that names both transports', () => {
    expect(() =>
      config({ hosts: [{ name: 'x', agentUrl: 'http://a:9797', url: 'tcp://a:2375' }] }),
    ).toThrow(/not both/);
  });

  it('refuses duplicate host names', () => {
    expect(() => config({ hosts: [{ name: 'x' }, { name: 'x' }] })).toThrow(/unique/);
  });

  it('refuses an agent URL that is not http', () => {
    expect(() => config({ hosts: [{ name: 'x', agentUrl: 'tcp://a:9797' }] })).toThrow(/http/);
  });
});
