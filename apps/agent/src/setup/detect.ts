/**
 * Finds the web server on this host, and where its config and logs live.
 *
 * The agent already has everything needed: the container list says what is running, and each
 * container's mounts say which host directory backs its config and log paths. That is what turns
 * "read the docs and work out your setup" into "paste this into this file".
 *
 * Deliberately read-only. The agent reports what it found and prints what to paste; it never
 * writes a web server's configuration or reloads it. A monitoring agent that can take the site
 * down is a worse trade than ten lines of copy-paste.
 */

export type WebServer = 'nginx' | 'apache' | 'caddy' | 'traefik';

export interface ContainerFactsForDetection {
  name: string;
  image: string;
  mounts: { source: string; destination: string }[];
}

export interface Detection {
  server: WebServer;
  /** Found through the Docker API, or by probing the host filesystem. */
  via: 'container' | 'host';
  containerName: string | null;
  /** Host path to drop a config file into, or null when it could not be worked out. */
  configDir: string | null;
  /** Host directory the server writes logs to, or null. */
  logDir: string | null;
  /** Where the *server* sees its own log directory — what goes in its config. */
  logDirInServer: string;
  reloadCommand: string;
}

interface ServerProfile {
  server: WebServer;
  /** Matched against the image reference and the container name. */
  images: RegExp;
  /** Mount destinations that mean "config lives here", most specific first. */
  configDestinations: string[];
  logDestinations: string[];
  logDirInServer: string;
  /** Host paths that mean the server is installed on the host rather than in a container. */
  hostConfigDirs: string[];
  containerReload: (name: string) => string;
  hostReload: string;
}

const PROFILES: ServerProfile[] = [
  {
    server: 'nginx',
    // openresty and the unprivileged images are nginx with a different name on the tin.
    images: /(^|\/)(nginx|openresty)/i,
    configDestinations: ['/etc/nginx/conf.d', '/etc/nginx'],
    logDestinations: ['/var/log/nginx'],
    logDirInServer: '/var/log/nginx',
    hostConfigDirs: ['/etc/nginx/conf.d'],
    containerReload: (name) => `docker exec ${name} nginx -t && docker exec ${name} nginx -s reload`,
    hostReload: 'sudo nginx -t && sudo nginx -s reload',
  },
  {
    server: 'apache',
    images: /(^|\/)(httpd|apache)/i,
    configDestinations: [
      '/usr/local/apache2/conf/extra',
      '/etc/apache2/conf-enabled',
      '/usr/local/apache2/conf',
      '/etc/apache2',
    ],
    logDestinations: ['/usr/local/apache2/logs', '/var/log/apache2', '/var/log/httpd'],
    logDirInServer: '/usr/local/apache2/logs',
    hostConfigDirs: ['/etc/apache2/conf-enabled', '/etc/httpd/conf.d'],
    containerReload: (name) => `docker exec ${name} httpd -t && docker exec ${name} httpd -k graceful`,
    hostReload: 'sudo apachectl configtest && sudo apachectl graceful',
  },
  {
    server: 'caddy',
    images: /(^|\/)caddy/i,
    configDestinations: ['/etc/caddy'],
    logDestinations: ['/var/log/caddy'],
    logDirInServer: '/var/log/caddy',
    hostConfigDirs: ['/etc/caddy'],
    containerReload: (name) => `docker exec ${name} caddy reload --config /etc/caddy/Caddyfile`,
    hostReload: 'sudo systemctl reload caddy',
  },
  {
    server: 'traefik',
    images: /(^|\/)traefik/i,
    configDestinations: ['/etc/traefik'],
    logDestinations: ['/var/log/traefik'],
    logDirInServer: '/var/log/traefik',
    hostConfigDirs: ['/etc/traefik'],
    containerReload: (name) => `docker restart ${name}`,
    hostReload: 'sudo systemctl restart traefik',
  },
];

/** The host directory backing the first destination the container actually mounts. */
function hostPathFor(
  mounts: ContainerFactsForDetection['mounts'],
  destinations: string[],
): string | null {
  for (const destination of destinations) {
    const mount = mounts.find((m) => m.destination === destination);
    if (mount) return mount.source;
  }
  return null;
}

/** Identifies web servers among running containers. */
export function detectInContainers(containers: ContainerFactsForDetection[]): Detection[] {
  const found: Detection[] = [];

  for (const profile of PROFILES) {
    const container = containers.find(
      (c) => profile.images.test(c.image) || profile.images.test(c.name),
    );
    if (!container) continue;

    found.push({
      server: profile.server,
      via: 'container',
      containerName: container.name,
      configDir: hostPathFor(container.mounts, profile.configDestinations),
      logDir: hostPathFor(container.mounts, profile.logDestinations),
      logDirInServer: profile.logDirInServer,
      reloadCommand: profile.containerReload(container.name),
    });
  }

  return found;
}

/**
 * Identifies a web server installed on the host rather than in a container.
 *
 * `exists` is passed in so the decision stays a pure function of what is on disk — the caller
 * probes through `hostRoot`, and the paths reported here are the host's own.
 */
export function detectOnHost(exists: (path: string) => boolean): Detection[] {
  const found: Detection[] = [];

  for (const profile of PROFILES) {
    const configDir = profile.hostConfigDirs.find((dir) => exists(dir));
    if (configDir === undefined) continue;

    found.push({
      server: profile.server,
      via: 'host',
      containerName: null,
      configDir,
      logDir: profile.logDestinations[0] ?? null,
      logDirInServer: profile.logDirInServer,
      reloadCommand: profile.hostReload,
    });
  }

  return found;
}

/**
 * Everything found, containers first.
 *
 * A host running nginx in a container *and* one on the host is unusual but real (a migration
 * half-done). Reporting both beats picking one and being wrong.
 */
export function detect(
  containers: ContainerFactsForDetection[],
  exists: (path: string) => boolean,
): Detection[] {
  const fromContainers = detectInContainers(containers);
  const seen = new Set(fromContainers.map((d) => d.server));
  return [...fromContainers, ...detectOnHost(exists).filter((d) => !seen.has(d.server))];
}
