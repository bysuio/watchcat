/**
 * How watchcat reaches one machine.
 *
 * `agent` is the only transport that can report host resources: the Docker API exposes no
 * filesystem usage and no host CPU figure at all (docs/decisions/0002-host-agent.md).
 */
export type HostTransport =
  | { kind: 'agent'; agentUrl: string; token: string | null }
  | { kind: 'docker'; url: string }
  | {
      kind: 'local';
      /** DOCKER_HOST when it is set; it takes precedence over the socket path. */
      dockerUrl: string | null;
      dockerSocketPath: string;
    };

export interface ResolvedHost {
  name: string;
  transport: HostTransport;
  /** What we dial, shown in alerts so the reader knows which address to check. */
  endpoint: string;
  /**
   * True for the single host watchcat derives when nothing is configured. Its containers keep
   * bare names (`web`, not `local/web`) so alerts and fingerprints stay identical to what
   * single-host installs have always had.
   */
  implicit: boolean;
}

/** Alert target for a container: `web` on the implicit host, `app-1/web` on a configured one. */
export function targetKey(host: ResolvedHost, name: string): string {
  return host.implicit ? name : `${host.name}/${name}`;
}

/** Whether this host can report CPU, memory and disk. Only a watchcat-agent can. */
export function reportsResources(host: ResolvedHost): boolean {
  return host.transport.kind === 'agent' || host.transport.kind === 'local';
}
