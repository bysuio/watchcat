import { describe, expect, it } from 'vitest';
import { ConfigError, DEFAULT_PORT, loadConfig } from './config.js';

const TOKEN = 'a'.repeat(32);

describe('loadConfig', () => {
  it('refuses to start without a token', () => {
    expect(() => loadConfig({})).toThrow(ConfigError);
    expect(() => loadConfig({})).toThrow(/WATCHCAT_AGENT_TOKEN/);
  });

  it('starts without a token only when that is spelled out', () => {
    const config = loadConfig({ WATCHCAT_AGENT_ALLOW_NO_AUTH: '1' });
    expect(config.token).toBeNull();
  });

  it('rejects a token short enough to guess', () => {
    expect(() => loadConfig({ WATCHCAT_AGENT_TOKEN: 'short' })).toThrow(/at least 16/);
  });

  it('defaults the port, bind address, host root and socket', () => {
    const config = loadConfig({ WATCHCAT_AGENT_TOKEN: TOKEN });
    expect(config).toMatchObject({
      port: DEFAULT_PORT,
      bind: '0.0.0.0',
      hostRoot: '/host',
      dockerSocketPath: '/var/run/docker.sock',
    });
  });

  it('rejects a port that is not a port', () => {
    expect(() => loadConfig({ WATCHCAT_AGENT_TOKEN: TOKEN, WATCHCAT_AGENT_PORT: '70000' })).toThrow(
      ConfigError,
    );
    expect(() => loadConfig({ WATCHCAT_AGENT_TOKEN: TOKEN, WATCHCAT_AGENT_PORT: 'x' })).toThrow(
      ConfigError,
    );
  });

  it('turns container reporting off on request', () => {
    const config = loadConfig({ WATCHCAT_AGENT_TOKEN: TOKEN, WATCHCAT_AGENT_DOCKER: 'false' });
    expect(config.dockerSocketPath).toBeNull();
  });

  it('allows an empty host root, for running outside a container', () => {
    const config = loadConfig({ WATCHCAT_AGENT_TOKEN: TOKEN, WATCHCAT_HOST_ROOT: '' });
    expect(config.hostRoot).toBe('');
  });

  it('treats a whitespace-only token as absent', () => {
    expect(() => loadConfig({ WATCHCAT_AGENT_TOKEN: '   ' })).toThrow(/WATCHCAT_AGENT_TOKEN/);
  });
});
