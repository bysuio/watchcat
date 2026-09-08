import { stat } from 'node:fs/promises';
import type { HostReading } from '@watchcat/host-metrics';
import { readHost } from '@watchcat/host-metrics';
import type Docker from 'dockerode';
import { collectContainers, type ContainerFacts } from './containers.js';
import { PROTOCOL_VERSION } from './config.js';

export interface Snapshot {
  protocolVersion: number;
  /**
   * `accessLog` is null when this host serves none. Its `size` is what lets watchcat attach at
   * the end of the file on a restart instead of re-reading it from the beginning, which would
   * re-aggregate minutes that already have rows and overwrite real history with a partial
   * replay. Same rule the local tailer follows.
   */
  agent: {
    version: string;
    startedAt: string;
    accessLog: { path: string; size: number } | null;
  };
  /** When the reading was taken, by the agent's clock. */
  at: string;
  host: HostReading;
  /** null when container reporting is switched off, or when the daemon could not be reached. */
  containers: ContainerFacts[] | null;
  /** Why `containers` is null, when that is a failure rather than a choice. */
  containerError: string | null;
}

export interface SnapshotDeps {
  version: string;
  startedAt: Date;
  hostRoot: string;
  docker: Docker | null;
  accessLogPath: string | null;
}

/** The log's current size, or null when none is configured or it does not exist yet. */
async function accessLogSize(path: string | null): Promise<{ path: string; size: number } | null> {
  if (path === null) return null;
  try {
    return { path, size: (await stat(path)).size };
  } catch {
    // Not created yet is the normal state on a fresh host; report size 0 so watchcat attaches
    // at the beginning and catches the first request rather than skipping the file's first day.
    return { path, size: 0 };
  }
}

/**
 * Takes one reading of everything this host can report.
 *
 * A Docker failure does not fail the snapshot: a daemon that is down is exactly when disk and
 * memory figures are most worth having. watchcat raises its own alert from `containerError`.
 */
export async function buildSnapshot(deps: SnapshotDeps): Promise<Snapshot> {
  const [host, containers, accessLog] = await Promise.all([
    readHost({ hostRoot: deps.hostRoot }),
    deps.docker === null
      ? Promise.resolve({ facts: null, error: null })
      : collectContainers(deps.docker).then(
          (facts) => ({ facts, error: null as string | null }),
          (error: unknown) => ({ facts: null, error: String(error) }),
        ),
    accessLogSize(deps.accessLogPath),
  ]);

  return {
    protocolVersion: PROTOCOL_VERSION,
    agent: {
      version: deps.version,
      startedAt: deps.startedAt.toISOString(),
      accessLog,
    },
    at: new Date().toISOString(),
    host,
    containers: containers.facts,
    containerError: containers.error,
  };
}
