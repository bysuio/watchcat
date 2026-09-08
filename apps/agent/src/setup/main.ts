import { existsSync } from 'node:fs';
import { join } from 'node:path';
import Docker from 'dockerode';
import { loadSetupContext } from './context.js';
import { renderReport } from './snippets.js';

/**
 * `watchcat-setup` — prints the web-server configuration to paste, with this host's real paths.
 *
 * Runs without a token: it is invoked with `docker exec` by someone who is already on the host.
 */
async function main(): Promise<void> {
  const hostRoot = process.env.WATCHCAT_HOST_ROOT ?? '/host';
  const socketPath = process.env.DOCKER_SOCKET?.trim() || '/var/run/docker.sock';

  const { detections, dockerError } = await loadSetupContext({
    docker: new Docker({ socketPath }),
    exists: (path) => existsSync(hostRoot === '' ? path : join(hostRoot, path)),
  });

  if (dockerError) {
    console.error(`Could not list containers (${dockerError}); checked the host filesystem only.`);
    console.error('');
  }

  console.log(renderReport(detections, hostRoot));
}

void main().catch((error: unknown) => {
  console.error(`watchcat-setup failed: ${String(error)}`);
  process.exitCode = 1;
});
