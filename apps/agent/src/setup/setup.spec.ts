import { describe, expect, it } from 'vitest';
import { detect, detectInContainers, detectOnHost } from './detect.js';
import { agentPath, renderInstructions, renderReport, startupHint } from './snippets.js';

/** Captured from a running host: nginx in a container, config and logs bind-mounted. */
const NGINX_CONTAINER = {
  name: 'nginx',
  image: 'nginx:latest',
  mounts: [
    { source: '/home/deploy/project/nginx/data/certbot/conf', destination: '/etc/letsencrypt' },
    { source: '/home/deploy/project/nginx/conf.d', destination: '/etc/nginx/conf.d' },
    { source: '/home/deploy/project/nginx/front', destination: '/usr/share/nginx/html' },
    { source: '/home/deploy/project/nginx/logs', destination: '/var/log/nginx' },
  ],
};

const OTHER_CONTAINERS = [
  { name: 'wordpress', image: 'wordpress:latest', mounts: [] },
  { name: 'qdrant', image: 'qdrant/qdrant', mounts: [] },
];

describe('detectInContainers', () => {
  it('finds nginx and reads its config and log directories off the mounts', () => {
    const [found] = detectInContainers([...OTHER_CONTAINERS, NGINX_CONTAINER]);
    expect(found).toMatchObject({
      server: 'nginx',
      via: 'container',
      containerName: 'nginx',
      configDir: '/home/deploy/project/nginx/conf.d',
      logDir: '/home/deploy/project/nginx/logs',
    });
  });

  it('recognises openresty and the unprivileged image as nginx', () => {
    expect(
      detectInContainers([{ name: 'web', image: 'openresty/openresty:alpine', mounts: [] }])[0]
        ?.server,
    ).toBe('nginx');
    expect(
      detectInContainers([{ name: 'web', image: 'nginxinc/nginx-unprivileged', mounts: [] }])[0]
        ?.server,
    ).toBe('nginx');
  });

  it('recognises Apache under its official image name', () => {
    expect(detectInContainers([{ name: 'web', image: 'httpd:2.4', mounts: [] }])[0]?.server).toBe(
      'apache',
    );
  });

  it('falls back to the container name when the image says nothing', () => {
    // A locally built image tagged `myproxy` still gets found if the container is named nginx.
    expect(detectInContainers([{ name: 'nginx', image: 'myproxy:latest', mounts: [] }])[0]?.server)
      .toBe('nginx');
  });

  it('reports null paths rather than guessing when nothing is mounted', () => {
    const [found] = detectInContainers([{ name: 'nginx', image: 'nginx', mounts: [] }]);
    expect(found?.configDir).toBeNull();
    expect(found?.logDir).toBeNull();
  });

  it('finds nothing among containers that are not web servers', () => {
    expect(detectInContainers(OTHER_CONTAINERS)).toEqual([]);
  });

  it('does not mistake a container merely mentioning a server for one', () => {
    expect(detectInContainers([{ name: 'app', image: 'my-nginx-exporter', mounts: [] }])).toEqual(
      [],
    );
  });
});

describe('detectOnHost', () => {
  it('finds a host installation by its config directory', () => {
    const found = detectOnHost((path) => path === '/etc/nginx/conf.d');
    expect(found[0]).toMatchObject({ server: 'nginx', via: 'host', configDir: '/etc/nginx/conf.d' });
    expect(found[0]?.reloadCommand).toMatch(/nginx -s reload/);
  });

  it('finds nothing on a host with no web server', () => {
    expect(detectOnHost(() => false)).toEqual([]);
  });
});

describe('detect', () => {
  it('prefers the container over a host install of the same server', () => {
    const found = detect([NGINX_CONTAINER], () => true);
    expect(found.filter((d) => d.server === 'nginx')).toHaveLength(1);
    expect(found.find((d) => d.server === 'nginx')?.via).toBe('container');
  });
});

describe('renderInstructions', () => {
  const nginx = detectInContainers([NGINX_CONTAINER])[0]!;

  it('names the exact file to create and the path the agent will read', () => {
    const text = renderInstructions(nginx, '/host');
    expect(text).toContain('/home/deploy/project/nginx/conf.d/00-watchcat.conf');
    expect(text).toContain(
      'WATCHCAT_AGENT_ACCESS_LOG: /host/home/deploy/project/nginx/logs/watchcat.log',
    );
  });

  it('writes the access_log path as the server sees it, not as the host does', () => {
    // The snippet goes inside nginx's own config, where /var/log/nginx is the mount point.
    expect(renderInstructions(nginx, '/host')).toContain('access_log /var/log/nginx/watchcat.log');
  });

  it('gives the reload command for that container by name', () => {
    expect(renderInstructions(nginx, '/host')).toContain('docker exec nginx nginx -s reload');
  });

  it('says plainly that Apache cannot carry latency', () => {
    const apache = detectInContainers([
      {
        name: 'web',
        image: 'httpd:2.4',
        mounts: [
          { source: '/srv/apache/conf', destination: '/usr/local/apache2/conf/extra' },
          { source: '/srv/apache/logs', destination: '/usr/local/apache2/logs' },
        ],
      },
    ])[0]!;
    const text = renderInstructions(apache, '/host');
    expect(text).toContain('latency (p95) will be unavailable');
    expect(text).not.toContain('"rt"');
  });

  it('explains why Caddy cannot be set up rather than printing a snippet that cannot work', () => {
    const caddy = detectInContainers([{ name: 'caddy', image: 'caddy:2', mounts: [] }])[0]!;
    const text = renderInstructions(caddy, '/host');
    // Wrapped for the terminal, so compare on collapsed whitespace.
    const flat = text.replace(/\s+/g, ' ');
    expect(flat).toMatch(/fixed field names/);
    expect(flat).toMatch(/Container health and host resources are unaffected/);
    expect(text).not.toContain('log_format');
  });

  it('admits it when the mounts do not reveal the paths', () => {
    const bare = detectInContainers([{ name: 'nginx', image: 'nginx', mounts: [] }])[0]!;
    expect(renderInstructions(bare, '/host')).toMatch(/Could not work out where/);
  });
});

describe('renderReport', () => {
  it('tells a host with no web server that nothing is wrong', () => {
    const text = renderReport([], '/host');
    expect(text).toMatch(/No web server found/);
    expect(text).toMatch(/Container health and host resources need none of this/);
  });
});

describe('startupHint', () => {
  it('points at the setup command when there is something to do', () => {
    const hint = startupHint(detectInContainers([NGINX_CONTAINER]));
    expect(hint).toContain('watchcat-setup');
    expect(hint).toContain('nginx');
  });

  it('stays quiet when the only server found cannot be set up anyway', () => {
    // Nagging about Caddy every restart helps nobody: there is no action to take.
    expect(startupHint(detectInContainers([{ name: 'caddy', image: 'caddy:2', mounts: [] }]))).toBeNull();
  });

  it('stays quiet when no web server is present', () => {
    expect(startupHint([])).toBeNull();
  });
});

describe('agentPath', () => {
  it('prefixes a host path with the bind mount', () => {
    expect(agentPath('/host', '/var/log/nginx/watchcat.log')).toBe(
      '/host/var/log/nginx/watchcat.log',
    );
  });

  it('leaves the path alone when not containerised', () => {
    expect(agentPath('', '/var/log/nginx/watchcat.log')).toBe('/var/log/nginx/watchcat.log');
  });

  it('does not double the slash on a trailing-slash root', () => {
    expect(agentPath('/host/', '/var/log/x')).toBe('/host/var/log/x');
  });
});
