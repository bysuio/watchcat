import type { WatchcatConfig } from '../config/config.schema.js';
import type { ResolvedHost } from './host.types.js';

export const LOCAL_HOST = 'local';

export interface ResolveResult {
  hosts: ResolvedHost[];
  /** Startup notices for the log: config that is accepted but worth saying out loud. */
  warnings: string[];
}

/**
 * Works out which machines to watch, from newest config shape to oldest.
 *
 * The precedence exists so upgrading never changes behaviour silently:
 *   1. top-level `hosts` — the current shape, the only one that can carry an agent
 *   2. `docker.hosts` — 0001's shape; container-only, still honoured unchanged
 *   3. neither — one implicit local host, exactly as single-server installs have always run
 *
 * Only case 3 is `implicit`, and only implicit hosts leave container names unprefixed. An
 * explicit list always prefixes, even a list of one: having asked for named hosts, seeing
 * `app-a/web` rather than `web` is the point.
 */
export function resolveHosts(
  config: Pick<WatchcatConfig, 'hosts' | 'docker'>,
  env: NodeJS.ProcessEnv = process.env,
): ResolveResult {
  const warnings: string[] = [];
  const dockerHostEnv = env.DOCKER_HOST?.trim() || null;

  if (config.hosts.length > 0) {
    if (config.docker.hosts.length > 0) {
      warnings.push(
        'Both `hosts` and `docker.hosts` are set; `docker.hosts` is ignored. Move any host ' +
          'missing from `hosts` up into it.',
      );
    }
    if (dockerHostEnv) {
      warnings.push(`DOCKER_HOST=${dockerHostEnv} is set but \`hosts\` is configured; ignoring it.`);
    }

    return {
      warnings,
      hosts: config.hosts.map((host) => {
        if (host.agentUrl) {
          return {
            name: host.name,
            transport: {
              kind: 'agent' as const,
              agentUrl: host.agentUrl,
              token: host.token ?? null,
            },
            endpoint: host.agentUrl,
            implicit: false,
          };
        }
        if (host.url) {
          return {
            name: host.name,
            transport: { kind: 'docker' as const, url: host.url },
            endpoint: host.url,
            implicit: false,
          };
        }
        return localHost(host.name, config.docker.socketPath, dockerHostEnv, false);
      }),
    };
  }

  if (config.docker.hosts.length > 0) {
    if (dockerHostEnv) {
      warnings.push(
        `DOCKER_HOST=${dockerHostEnv} is set but docker.hosts is configured; ignoring it.`,
      );
    }
    return {
      warnings,
      hosts: config.docker.hosts.map((host) => ({
        name: host.name,
        transport: { kind: 'docker' as const, url: host.url },
        endpoint: host.url,
        implicit: false,
      })),
    };
  }

  if (dockerHostEnv) {
    // docker compose forwards the whole .env into this container, so a DOCKER_HOST meant for the
    // compose CLI on the host lands here too — and points at a socket that does not exist inside
    // the container. Always say which endpoint won.
    warnings.push(`DOCKER_HOST=${dockerHostEnv} is set; docker.socketPath is ignored.`);
  }

  return {
    warnings,
    hosts: [localHost(LOCAL_HOST, config.docker.socketPath, dockerHostEnv, true)],
  };
}

function localHost(
  name: string,
  socketPath: string,
  dockerHostEnv: string | null,
  implicit: boolean,
): ResolvedHost {
  return {
    name,
    transport: { kind: 'local', dockerUrl: dockerHostEnv, dockerSocketPath: socketPath },
    endpoint: dockerHostEnv ?? socketPath,
    implicit,
  };
}
