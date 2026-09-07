import { z } from 'zod';

/** `example.com`, `example.com:8443` -> { host, port } */
function parseHostPort(value: string): { host: string; port?: number } {
  const trimmed = value
    .trim()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '');
  const match = /^(.+):(\d+)$/.exec(trimmed);
  if (match) return { host: match[1], port: Number(match[2]) };
  return { host: trimmed };
}

const sslTarget = z.preprocess(
  (value) => (typeof value === 'string' ? parseHostPort(value) : value),
  z.object({
    host: z.string().min(1),
    port: z.number().int().min(1).max(65535).default(443),
    /** SNI name to send, when it differs from the host being dialled. */
    serverName: z.string().optional(),
  }),
);

const webhook = z.object({ webhookUrl: z.url() });

export const alertsSchema = z
  .object({
    slack: webhook.optional(),
    discord: webhook.optional(),
    /** Minimum gap between two notifications for the same fingerprint. */
    cooldownMinutes: z.number().int().min(0).default(30),
    /** Send a follow-up when a failing check goes back to normal. */
    notifyRecovery: z.boolean().default(true),
  })
  .prefault({});

export const sslSchema = z
  .object({
    enabled: z.boolean().default(true),
    /** Cron expression, evaluated in `timezone`. Default: every day at 09:00. */
    schedule: z.string().default('0 9 * * *'),
    timezone: z.string().default('UTC'),
    /** Warn once as each of these day-thresholds is crossed. */
    warnDays: z.array(z.number().int().positive()).default([14, 7, 3, 1]),
    /** Below this many days left the alert is raised as critical instead of warning. */
    criticalDays: z.number().int().min(0).default(3),
    timeoutMs: z.number().int().positive().default(10_000),
    targets: z.array(sslTarget).default([]),
  })
  .prefault({});

/** A Docker daemon to poll. `unix://` for a mounted socket, `tcp://` or `https://` for a remote one. */
const dockerHost = z.object({
  /** Shown in the dashboard and prefixed to container names in alerts, e.g. `app-1/web`. */
  name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/, 'letters, digits, `_`, `.` and `-` only'),
  url: z
    .string()
    .regex(/^(unix|tcp|http|https):\/\/.+/, 'must start with unix://, tcp://, http:// or https://'),
});

export const dockerSchema = z
  .object({
    enabled: z.boolean().default(true),
    /** Used when `hosts` is empty. */
    socketPath: z.string().default('/var/run/docker.sock'),
    /**
     * Daemons to poll instead of `socketPath`. Each one is polled independently, so one being
     * unreachable does not blind the others. See docs/security.md for the socket-proxy setup
     * that makes a remote daemon safe to expose.
     */
    hosts: z
      .array(dockerHost)
      .default([])
      .refine((hosts) => new Set(hosts.map((h) => h.name)).size === hosts.length, {
        message: 'host names must be unique',
      }),
    intervalSeconds: z.number().int().min(5).default(30),
    /** Glob patterns matched against container names. */
    include: z.array(z.string()).default(['*']),
    exclude: z.array(z.string()).default([]),
    /** Consecutive bad polls required before alerting, to ride out restarts. */
    failuresBeforeAlert: z.number().int().min(1).default(2),
    /** A running container with no HEALTHCHECK counts as healthy. */
    treatNoHealthcheckAsOk: z.boolean().default(true),
  })
  .prefault({});

const trafficTarget = z.object({
  name: z.string().min(1),
  /** Matched against nginx `$host`. Supports `*` globs. */
  hosts: z.array(z.string()).default([]),
  /** Matched against nginx `$upstream_addr`, e.g. `172.18.0.4:3000`. Supports `*` globs. */
  upstreams: z.array(z.string()).default([]),
  /** Matched against the request path as a literal prefix. */
  pathPrefix: z.array(z.string()).default([]),
  alerts: z
    .object({
      /** Alert when 5xx share of a one-minute bucket exceeds this percentage. */
      errorRatePercent: z.number().min(0).max(100).optional(),
      /** Ignore the error-rate rule below this many requests in the bucket. */
      minRequests: z.number().int().min(1).default(20),
      /** Alert when requests in a one-minute bucket exceed this. */
      maxRequestsPerMinute: z.number().int().positive().optional(),
      /** Alert when a target that normally sees traffic goes silent this long. */
      noTrafficMinutes: z.number().int().positive().optional(),
    })
    .prefault({}),
});

export const trafficSchema = z
  .object({
    enabled: z.boolean().default(false),
    accessLogPath: z.string().default('/logs/access.log'),
    /** `json` needs the log_format from docs/nginx.md. `combined` is stock nginx. */
    format: z.enum(['json', 'combined']).default('json'),
    retentionDays: z.number().int().positive().default(30),
    /** Bucket requests that match no target under the name `_unmatched`. */
    captureUnmatched: z.boolean().default(true),
    targets: z.array(trafficTarget).default([]),
  })
  .prefault({});

export const watchcatConfigSchema = z.object({
  alerts: alertsSchema,
  ssl: sslSchema,
  docker: dockerSchema,
  traffic: trafficSchema,
});

export type WatchcatConfig = z.infer<typeof watchcatConfigSchema>;
export type SslTargetConfig = WatchcatConfig['ssl']['targets'][number];
export type DockerHostConfig = WatchcatConfig['docker']['hosts'][number];
export type TrafficTargetConfig = WatchcatConfig['traffic']['targets'][number];
