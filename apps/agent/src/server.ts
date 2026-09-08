import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { authorize } from './auth.js';
import { readLogChunk } from './logs.js';
import { PROTOCOL_VERSION, type AgentConfig } from './config.js';
import type { Snapshot } from './snapshot.js';

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    // Nothing here is cacheable and a stale reading is worse than no reading.
    'cache-control': 'no-store',
  });
  response.end(payload);
}

export interface ServerDeps {
  config: AgentConfig;
  version: string;
  takeSnapshot: () => Promise<Snapshot>;
  log: (message: string) => void;
  logError: (message: string) => void;
}

/**
 * Serves raw access-log lines from `offset`.
 *
 * Answers 200 with `enabled: false` rather than 404 when no log is configured: the caller then
 * checks one boolean instead of telling a "not configured" 404 apart from a "wrong path" one.
 */
async function serveLogs(
  deps: ServerDeps,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const configured = deps.config.accessLogPath;
  if (configured === null) {
    sendJson(response, 200, {
      enabled: false,
      reason: 'WATCHCAT_AGENT_ACCESS_LOG is not set on this host.',
    });
    return;
  }

  const query = new URL(request.url ?? '/', 'http://agent').searchParams;
  const raw = query.get('offset');
  const offset = raw === null ? 0 : Number(raw);
  if (!Number.isInteger(offset) || offset < 0) {
    sendJson(response, 400, { error: '`offset` must be a non-negative integer.' });
    return;
  }

  try {
    sendJson(response, 200, { enabled: true, ...(await readLogChunk(configured, offset)) });
  } catch (error) {
    // A log that has not been created yet is the normal state on a fresh host, not a failure
    // worth a 500 — the caller keeps its offset and asks again.
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      sendJson(response, 200, {
        enabled: true,
        missing: true,
        path: configured,
        offset,
        nextOffset: offset,
        size: 0,
        lines: [],
        rotated: false,
        skippedOversizedLine: false,
      });
      return;
    }
    deps.logError(`Reading ${configured} failed: ${String(error)}`);
    sendJson(response, 500, { error: 'Could not read the access log.' });
  }
}

export function createAgentServer(deps: ServerDeps): Server {
  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const path = (request.url ?? '/').split('?')[0];

    if (request.method !== 'GET') {
      sendJson(response, 405, { error: 'Only GET is supported.' });
      return;
    }

    // Unauthenticated on purpose: the container HEALTHCHECK calls it from inside the container,
    // and it reveals nothing but that the process is up.
    if (path === '/health') {
      sendJson(response, 200, {
        status: 'ok',
        version: deps.version,
        protocolVersion: PROTOCOL_VERSION,
        uptimeSeconds: Math.round(process.uptime()),
      });
      return;
    }

    if (path !== '/v1/snapshot' && path !== '/v1/logs') {
      sendJson(response, 404, { error: `No route for ${path}.` });
      return;
    }

    const auth = authorize(deps.config.token, request.headers.authorization);
    if (!auth.ok) {
      sendJson(response, auth.status, { error: auth.error });
      return;
    }

    if (path === '/v1/logs') {
      await serveLogs(deps, request, response);
      return;
    }

    try {
      sendJson(response, 200, await deps.takeSnapshot());
    } catch (error) {
      // The reason goes to the agent's own log; the caller gets a flat message. Whoever is
      // holding a rejected token should not learn the host's paths from an error string.
      deps.logError(`Snapshot failed: ${String(error)}`);
      sendJson(response, 500, { error: 'Could not read host metrics.' });
    }
  };

  const server = createServer((request, response) => {
    void handle(request, response).catch((error: unknown) => {
      deps.logError(`Unhandled request error: ${String(error)}`);
      if (!response.headersSent) sendJson(response, 500, { error: 'Internal error.' });
      else response.end();
    });
  });

  // A stuck reader must not hold a socket open forever; watchcat re-polls on its own interval.
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  return server;
}
