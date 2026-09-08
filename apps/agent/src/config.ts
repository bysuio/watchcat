/** Protocol version carried in every snapshot, so watchcat can refuse a payload it cannot read. */
export const PROTOCOL_VERSION = 1;

export const DEFAULT_PORT = 9797;

export interface AgentConfig {
  port: number;
  /** Inside a container this is the container's interface; the published port decides exposure. */
  bind: string;
  /** Shared secret required on /v1/snapshot. null only when auth was explicitly waived. */
  token: string | null;
  /** Where the host's filesystem tree is mounted. Empty when running outside a container. */
  hostRoot: string;
  /** null disables container reporting; the agent then serves host resources only. */
  dockerSocketPath: string | null;
  /**
   * Access log to serve at `/v1/logs`, or null to serve none.
   *
   * A path on this host, like `dockerSocketPath` — not a format and not a rule. The agent never
   * looks inside a line; which web server wrote it and how to read it is decided by
   * `traffic.format` on the watchcat server, which is what lets one agent serve nginx, Apache
   * or anything else that appends to a file.
   */
  accessLogPath: string | null;
}

export class ConfigError extends Error {}

/**
 * Reads the agent's configuration from the environment.
 *
 * Refuses to start without a token unless `WATCHCAT_AGENT_ALLOW_NO_AUTH=1`. The socket proxy
 * this agent replaces had no authentication at all and leaned entirely on being bound to a
 * private address — an assumption that is quietly wrong the moment someone publishes the port
 * on a public interface. Making the insecure case something you have to type keeps that
 * decision visible in the compose file rather than in someone's memory.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AgentConfig {
  const token = env.WATCHCAT_AGENT_TOKEN?.trim() || null;
  const allowNoAuth = env.WATCHCAT_AGENT_ALLOW_NO_AUTH === '1';

  if (token === null && !allowNoAuth) {
    throw new ConfigError(
      'WATCHCAT_AGENT_TOKEN is not set. Generate one with `openssl rand -hex 32` and give the ' +
        'same value to watchcat as `hosts[].token`. To run without authentication anyway — only ' +
        'on a network where anyone who can reach this port is already trusted — set ' +
        'WATCHCAT_AGENT_ALLOW_NO_AUTH=1.',
    );
  }

  if (token !== null && token.length < 16) {
    throw new ConfigError(
      `WATCHCAT_AGENT_TOKEN is ${token.length} characters; use at least 16. ` +
        'A short token is guessable over a network nobody is watching.',
    );
  }

  const port = Number(env.WATCHCAT_AGENT_PORT ?? DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ConfigError(`WATCHCAT_AGENT_PORT=${env.WATCHCAT_AGENT_PORT} is not a valid port.`);
  }

  return {
    port,
    bind: env.WATCHCAT_AGENT_BIND?.trim() || '0.0.0.0',
    token,
    hostRoot: env.WATCHCAT_HOST_ROOT ?? '/host',
    dockerSocketPath:
      env.WATCHCAT_AGENT_DOCKER === 'false'
        ? null
        : (env.DOCKER_SOCKET?.trim() || '/var/run/docker.sock'),
    accessLogPath: env.WATCHCAT_AGENT_ACCESS_LOG?.trim() || null,
  };
}
