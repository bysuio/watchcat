import { existsSync } from 'node:fs';
import { join } from 'node:path';
import Docker from 'dockerode';
import { ConfigError, loadConfig } from './config.js';
import { loadSetupContext } from './setup/context.js';
import { startupHint } from './setup/snippets.js';
import { createAgentServer } from './server.js';
import { buildSnapshot } from './snapshot.js';

const VERSION = process.env.WATCHCAT_AGENT_VERSION ?? '0.1.0';

function log(message: string): void {
  console.log(`[watchcat-agent] ${message}`);
}

function logError(message: string): void {
  console.error(`[watchcat-agent] ${message}`);
}

function main(): void {
  let config;
  try {
    config = loadConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      logError(error.message);
      process.exit(2);
    }
    throw error;
  }

  const startedAt = new Date();
  const docker =
    config.dockerSocketPath === null ? null : new Docker({ socketPath: config.dockerSocketPath });

  const server = createAgentServer({
    config,
    version: VERSION,
    log,
    logError,
    takeSnapshot: () =>
      buildSnapshot({
        version: VERSION,
        startedAt,
        hostRoot: config.hostRoot,
        docker,
        accessLogPath: config.accessLogPath,
      }),
  });

  server.listen(config.port, config.bind, () => {
    log(`watchcat-agent ${VERSION} listening on http://${config.bind}:${config.port}`);
    log(
      config.dockerSocketPath === null
        ? 'Containers: disabled (host resources only).'
        : `Containers: via ${config.dockerSocketPath}.`,
    );
    log(`Host root: ${config.hostRoot === '' ? '/ (not containerised)' : config.hostRoot}`);
    if (config.accessLogPath === null) {
      // Only when there is nothing configured, and only if there is an action to suggest.
      // Nagging on every restart about a server that cannot be set up helps nobody.
      void loadSetupContext({
        docker,
        exists: (path) =>
          existsSync(config.hostRoot === '' ? path : join(config.hostRoot, path)),
      })
        .then(({ detections }) => {
          const hint = startupHint(detections);
          log(hint ?? 'Access log: none (set WATCHCAT_AGENT_ACCESS_LOG to serve one).');
        })
        .catch(() => log('Access log: none (set WATCHCAT_AGENT_ACCESS_LOG to serve one).'));
    } else {
      log(`Access log: ${config.accessLogPath}.`);
    }
    if (config.token === null) {
      logError(
        'Running WITHOUT authentication (WATCHCAT_AGENT_ALLOW_NO_AUTH=1). Anyone who can reach ' +
          'this port can read this host\'s container list and resource usage.',
      );
    }
  });

  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
      log(`${signal} received, shutting down.`);
      server.close(() => process.exit(0));
    });
  }
}

main();
