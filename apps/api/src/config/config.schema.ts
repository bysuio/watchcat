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

const hostName = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/, 'letters, digits, `_`, `.` and `-` only');

const sslTarget = z.preprocess(
  (value) => (typeof value === 'string' ? parseHostPort(value) : value),
  z.object({
    host: z.string().min(1),
    port: z.number().int().min(1).max(65535).default(443),
    /** SNI name to send, when it differs from the host being dialled. */
    serverName: z.string().optional(),
    /**
     * `hosts[].name`s to check this name on, each by dialling that host's agent address with the
     * name as SNI. Unset: one check, through DNS, of whichever server the name points at.
     */
    hosts: z.array(hostName).min(1).optional(),
  }),
);

const webhook = z.object({ webhookUrl: z.url() });

/**
 * Discord ids are 64-bit numbers. Written bare in YAML they parse as a float and lose their last
 * digits, which would point at some other channel or user — so only a quoted string is accepted.
 */
const snowflake = z
  .string({ error: 'must be a quoted string — a bare number loses its last digits' })
  .regex(/^\d{17,20}$/, 'must be a Discord id (17–20 digits)');

/**
 * A Discord bot in place of the webhook. It posts the same alerts, with buttons that mute the
 * alert or forget a container that has disappeared.
 *
 * The bot keeps an outgoing connection to Discord and receives button presses over it, so
 * watchcat opens no port for this.
 */
const discordBot = z.object({
  token: z.string().min(1),
  channelId: snowflake,
  /**
   * Who may press the buttons. Anyone in the channel can see them; only these users act.
   * Required, because an empty list would mean either "nobody" or "everybody", and both are a
   * surprise for someone.
   */
  allowedUserIds: z.array(snowflake).min(1),
});

/**
 * Minimum gap between two notifications for the same fingerprint, per severity. 0 = announce
 * once and never repeat. A bare number is still accepted and applies to both.
 *
 * Warnings repeat every three days by default and criticals every half hour, because the two say
 * different things. A critical is "go and look now", and repeating it is the point. A warning
 * is "this is drifting" — a disk at 81% will still be at 81% in thirty minutes, and saying so
 * forty-eight times a day is what teaches people to mute the channel entirely.
 */
const cooldownMinutesSchema = z.preprocess(
  (value) => (typeof value === 'number' ? { critical: value, warning: value } : value),
  z
    .object({
      critical: z.number().int().min(0).default(30),
      warning: z.number().int().min(0).default(4320),
    })
    .prefault({}),
);

export const alertsSchema = z
  .object({
    slack: webhook.optional(),
    discord: webhook.optional(),
    discordBot: discordBot.optional(),
    cooldownMinutes: cooldownMinutesSchema,
    /** Send a follow-up when a failing check goes back to normal. */
    notifyRecovery: z.boolean().default(true),
    /**
     * How long a host must stay unreachable before it is paged. The path between two servers
     * goes dark for 30–60 seconds now and then and comes back on its own; `0` pages the first
     * failed poll.
     */
    unreachableAfterSeconds: z.number().int().min(0).default(90),
  })
  // Both would post every alert to Discord twice, and only one of the two copies has buttons.
  .refine((alerts) => !(alerts.discord && alerts.discordBot), {
    message: 'set `discord` (a webhook) or `discordBot`, not both',
    path: ['discordBot'],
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

/**
 * A machine to watch.
 *
 * `agentUrl` points at a watchcat-agent, which reports containers *and* host resources over one
 * connection. `url` points at a bare Docker daemon or socket proxy, which can only ever report
 * containers — the Docker API exposes no filesystem or CPU usage (docs/decisions/0002). Neither
 * means "this machine", read directly.
 */
const hostEntry = z
  .object({
    /** Shown in the dashboard and prefixed to container names in alerts, e.g. `app-1/web`. */
    name: hostName,
    /** Base URL of a watchcat-agent, e.g. `http://10.0.0.11:9797`. */
    agentUrl: z
      .string()
      .regex(/^https?:\/\/.+/, 'must start with http:// or https://')
      .optional(),
    /** Shared secret the agent was started with (`WATCHCAT_AGENT_TOKEN`). */
    token: z.string().min(1).optional(),
    /** A Docker daemon: `unix://` for a mounted socket, `tcp://` or `https://` for a remote one. */
    url: z
      .string()
      .regex(
        /^(unix|tcp|http|https):\/\/.+/,
        'must start with unix://, tcp://, http:// or https://',
      )
      .optional(),
  })
  .refine((host) => !(host.agentUrl && host.url), {
    message: 'set `agentUrl` (watchcat-agent) or `url` (Docker daemon), not both',
  });

/** The legacy shape of `docker.hosts[]`, kept working so 0001 configs need no edit. */
const dockerHost = z.object({
  name: hostName,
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
    /**
     * Consecutive healthy polls required before an alert resolves. A restarted container reports
     * `starting` and may well fail again: announcing "healthy again" on the restart is how a fix
     * that changed nothing reads as a fix (2026-11-13, an outage closed by its own notice).
     */
    successesBeforeResolve: z.number().int().min(1).default(4),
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
    /**
     * Local file to tail. An empty string turns the local tailer off, which is what you want
     * once the log arrives from an agent instead — running both would count every request
     * twice.
     */
    accessLogPath: z.string().default('/logs/access.log'),
    /** `json` needs the log_format from docs/nginx.md. `combined` is stock nginx. */
    format: z.enum(['json', 'combined']).default('json'),
    retentionDays: z.number().int().positive().default(30),
    /** Bucket requests that match no target under the name `_unmatched`. */
    captureUnmatched: z.boolean().default(true),
    targets: z.array(trafficTarget).default([]),
  })
  .prefault({});

/**
 * Where to look. Empty means "derive it": from `docker.hosts` when that is set, otherwise a
 * single implicit local host. Every watcher that is per-machine — containers, resources —
 * iterates this one list.
 */
export const hostsSchema = z
  .array(hostEntry)
  .default([])
  .refine((hosts) => new Set(hosts.map((h) => h.name)).size === hosts.length, {
    message: 'host names must be unique',
  });

/** Warn and critical bands for a percentage, with the ordering between them enforced. */
function thresholds(warn: number, critical: number) {
  return z
    .object({
      warnPercent: z.number().min(1).max(100).default(warn),
      criticalPercent: z.number().min(1).max(100).default(critical),
      /**
       * How long the threshold must hold before alerting. 0 alerts on the first reading.
       * CPU and memory spike constantly; a disk that is full stays full, which is why disk
       * has no equivalent.
       */
      forMinutes: z.number().int().min(0).default(5),
    })
    .prefault({})
    .refine((band) => band.criticalPercent >= band.warnPercent, {
      message: '`criticalPercent` must not be below `warnPercent`',
    });
}

export const systemSchema = z
  .object({
    enabled: z.boolean().default(true),
    intervalSeconds: z.number().int().min(10).default(60),
    /** How long the CPU and memory history behind the dashboard charts is kept. */
    retentionDays: z.number().int().positive().default(14),
    disk: z
      .object({
        /** Mount points to watch, `*` allowed. Excludes win over includes. */
        include: z.array(z.string()).default(['*']),
        exclude: z.array(z.string()).default([]),
        warnPercent: z.number().min(1).max(100).default(80),
        criticalPercent: z.number().min(1).max(100).default(90),
      })
      .prefault({})
      .refine((disk) => disk.criticalPercent >= disk.warnPercent, {
        message: '`criticalPercent` must not be below `warnPercent`',
      }),
    cpu: thresholds(85, 95),
    memory: thresholds(85, 95),
  })
  .prefault({});

const failoverTarget = z.object({
  /** The DNS name to move, e.g. `blog.example.net`. One A record. */
  record: z.string().regex(/^[A-Za-z0-9.-]+$/, 'a plain DNS name, no scheme or path'),
  /** The `hosts[].name` the containers below run on. */
  host: hostName,
  /** The record moves when any of these has been down for `downForSeconds`. */
  containers: z.array(z.string().min(1)).min(1),
  /** Where the record points normally, and where it points during a failover. */
  primary: z.ipv4(),
  dr: z.ipv4(),
  /**
   * The `hosts[].name` of the DR server. When set, a switch happens only while the latest poll
   * of it showed `drContainers` healthy; a DR that is down or unreachable gets an alert instead.
   */
  drHost: hostName.optional(),
  /** The containers DR needs up to serve the record. Default: the same names as `containers`. */
  drContainers: z.array(z.string().min(1)).min(1).optional(),
});

/**
 * Moving a DNS record to a standby server when a container on the main one goes down
 * (docs/decisions/0006-dns-failover.md).
 *
 * A container the agent *reports* as down counts after `downForSeconds`. A host watchcat cannot
 * reach counts only with `unreachableForSeconds`, and only while DR answers: the path between
 * watchcat and the host drops on its own (0005), and DR answering is what says the fault is not
 * on watchcat's side. Switching back is always a person's call, from the Discord button.
 */
export const failoverSchema = z
  .object({
    /** `suggest` posts a "Switch to DR" button and waits; `auto` switches and says so. */
    mode: z.enum(['off', 'suggest', 'auto']).default('off'),
    downForSeconds: z.number().int().min(30).default(180),
    /**
     * When set, a host that gives no container list for this long moves every record on it —
     * but only records with a `drHost`, and only while DR answers healthy. Unset: an unreachable
     * host never moves anything. Keep it well above the drops a flaky link makes (0005).
     */
    unreachableForSeconds: z.number().int().min(60).optional(),
    /** TTL written with every change. Lower the record's TTL by hand beforehand too. */
    ttl: z.number().int().min(30).default(60),
    route53: z
      .object({
        hostedZoneId: z.string().min(1),
        accessKeyId: z.string().min(1),
        secretAccessKey: z.string().min(1),
      })
      .optional(),
    targets: z
      .array(failoverTarget)
      .default([])
      .refine(
        (targets) => new Set(targets.map((t) => t.record.toLowerCase())).size === targets.length,
        { message: 'each record may appear once' },
      ),
  })
  .refine((failover) => failover.mode === 'off' || failover.route53 !== undefined, {
    message: '`route53` is required unless `mode` is off',
    path: ['route53'],
  })
  .prefault({});

export const watchcatConfigSchema = z.object({
  hosts: hostsSchema,
  alerts: alertsSchema,
  ssl: sslSchema,
  docker: dockerSchema,
  system: systemSchema,
  traffic: trafficSchema,
  failover: failoverSchema,
});

export type WatchcatConfig = z.infer<typeof watchcatConfigSchema>;
export type SslTargetConfig = WatchcatConfig['ssl']['targets'][number];
export type DockerHostConfig = WatchcatConfig['docker']['hosts'][number];
export type HostEntryConfig = WatchcatConfig['hosts'][number];
export type SystemConfig = WatchcatConfig['system'];
export type CooldownConfig = WatchcatConfig['alerts']['cooldownMinutes'];
export type TrafficTargetConfig = WatchcatConfig['traffic']['targets'][number];
export type FailoverConfig = WatchcatConfig['failover'];
export type FailoverTargetConfig = FailoverConfig['targets'][number];
