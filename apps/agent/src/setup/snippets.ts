import type { Detection } from './detect.js';

/** Where the agent sees a host path, once `/` is bind-mounted at `hostRoot`. */
export function agentPath(hostRoot: string, hostPath: string): string {
  if (hostRoot === '') return hostPath;
  return `${hostRoot.replace(/\/+$/, '')}${hostPath}`;
}

const NGINX_SNIPPET = `log_format watchcat escape=json
  '{'
    '"time":"$time_iso8601","host":"$host","method":"$request_method",'
    '"uri":"$uri","status":"$status","bytes":"$body_bytes_sent",'
    '"rt":"$request_time","upstream":"$upstream_addr"'
  '}';

access_log LOGDIR/watchcat.log watchcat;`;

/**
 * Apache's equivalent, minus latency.
 *
 * `%T` is whole seconds — useless resolution for a p95 — and `%{ms}T` is milliseconds, which
 * watchcat reads as seconds. Rather than emit a figure that is wrong by 1000x with no error,
 * the field is left out and the tool says so. Everything else Apache can express exactly.
 */
const APACHE_SNIPPET = `LogFormat "{\\"time\\":\\"%{%Y-%m-%dT%H:%M:%S%z}t\\",\\"host\\":\\"%v\\",\\"method\\":\\"%m\\",\\"uri\\":\\"%U\\",\\"status\\":\\"%>s\\",\\"bytes\\":\\"%B\\"}" watchcat
CustomLog LOGDIR/watchcat.log watchcat`;

interface Template {
  fileName: string;
  snippet: string;
  /** Said out loud after the snippet, when the format cannot carry everything. */
  caveat?: string;
}

const TEMPLATES: Partial<Record<Detection['server'], Template>> = {
  nginx: { fileName: '00-watchcat.conf', snippet: NGINX_SNIPPET },
  apache: {
    fileName: 'watchcat.conf',
    snippet: APACHE_SNIPPET,
    caveat:
      'Apache cannot express request time in seconds, so latency (p95) will be unavailable.\n' +
      'Request counts, error rates, bytes and host matching all work.',
  },
};

/** Why a detected server cannot be set up, when that is the case. */
const UNSUPPORTED: Partial<Record<Detection['server'], string>> = {
  caddy:
    "Caddy's JSON encoder uses fixed field names (ts, request.host, size) and core Caddy\n" +
    'cannot rename them, so watchcat cannot read its access log. Container health and host\n' +
    'resources are unaffected — only request counting is unavailable.',
  traefik:
    'Traefik can select which access-log fields to emit but not rename them, so watchcat\n' +
    'cannot read its log. Container health and host resources are unaffected — only request\n' +
    'counting is unavailable.',
};

function indent(text: string, by = '   '): string {
  return text
    .split('\n')
    .map((line) => (line === '' ? line : by + line))
    .join('\n');
}

/** The copy-paste instructions for one detected server. */
export function renderInstructions(detection: Detection, hostRoot: string): string {
  const where =
    detection.via === 'container'
      ? `container \`${detection.containerName}\``
      : 'installed on the host';
  const header = `${detection.server} detected (${where})`;

  const unsupported = UNSUPPORTED[detection.server];
  if (unsupported) return `${header}\n\n${indent(unsupported)}`;

  const template = TEMPLATES[detection.server];
  if (!template) return `${header}\n\n${indent('No template for this server yet.')}`;

  if (detection.configDir === null || detection.logDir === null) {
    return (
      `${header}\n\n` +
      indent(
        'Could not work out where its config and logs live from the container mounts.\n' +
          'See docs/nginx.md and set the paths by hand.',
      )
    );
  }

  const snippet = template.snippet.replace('LOGDIR', detection.logDirInServer);
  const configFile = `${detection.configDir.replace(/\/+$/, '')}/${template.fileName}`;
  const logOnHost = `${detection.logDir.replace(/\/+$/, '')}/watchcat.log`;

  return [
    header,
    '',
    `1. Save this as ${configFile}`,
    '',
    indent(snippet),
    '',
    `2. ${detection.reloadCommand}`,
    '',
    '3. Add to this agent and restart it:',
    '',
    indent(`WATCHCAT_AGENT_ACCESS_LOG: ${agentPath(hostRoot, logOnHost)}`),
    ...(template.caveat ? ['', indent(`Note: ${template.caveat}`)] : []),
  ].join('\n');
}

/** The whole report, for `watchcat-setup`. */
export function renderReport(detections: Detection[], hostRoot: string): string {
  if (detections.length === 0) {
    return [
      'No web server found on this host.',
      '',
      'watchcat looked for nginx, Apache, Caddy and Traefik among the running containers',
      'and in the usual config directories. If yours is elsewhere, docs/nginx.md explains',
      'the log format to add by hand.',
      '',
      'Container health and host resources need none of this — they already work.',
    ].join('\n');
  }

  return [
    'Request counting needs your web server to log a few fields it does not log by default.',
    'Paste the following, then restart this agent.',
    '',
    ...detections.flatMap((d) => [renderInstructions(d, hostRoot), '']),
  ]
    .join('\n')
    .trimEnd();
}

/** One line for the startup log, pointing at the full report. */
export function startupHint(detections: Detection[]): string | null {
  const actionable = detections.filter((d) => UNSUPPORTED[d.server] === undefined);
  if (actionable.length === 0) return null;
  const names = actionable.map((d) => d.server).join(', ');
  return (
    `Access log: none. ${names} detected on this host — run ` +
    '`docker exec watchcat-agent watchcat-setup` for the config to paste.'
  );
}
