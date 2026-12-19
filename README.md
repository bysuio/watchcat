<h1 align="center">watchcat</h1>

<p align="center">
  <strong>Self-hosted monitoring for your on-premise servers.</strong><br>
  TLS expiry, Docker container health, disk/CPU/memory, and per-container request counts — from one YAML file.
</p>

<p align="center">
  <a href="LICENSE"><img alt="MIT licence" src="https://img.shields.io/badge/licence-MIT-blue.svg"></a>
  <img alt="Node 20+" src="https://img.shields.io/badge/node-%E2%89%A520-339933?logo=node.js&logoColor=white">
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white">
</p>

<p align="center">
  <img alt="watchcat dashboard showing certificate expiry, container health, and request traffic" src="docs/images/dashboard.png" width="100%">
</p>

---

## Why

Most server monitoring is built for fleets. If you run **a box or three** — a VPS, an office
server, a rack in a closet — Prometheus plus Grafana plus Alertmanager plus exporters is four
services and a weekend to answer four questions:

1. Is a certificate about to expire?
2. Did a container die or go unhealthy?
3. Is a disk filling up, or a machine out of memory?
4. How much traffic is each service actually getting, and is any of it failing?

watchcat answers exactly those four and stops. One `docker compose up`, one `watchcat.yml`, one
SQLite file — and, on each *other* machine you watch, one small agent, because CPU and disk
figures exist only inside that host's kernel and nothing exposes them over the network. No
scrape config, no query language, no second database.

## What it watches

### TLS certificate expiry

Connects to each host you list and reports the leaf certificate. Warns as each threshold is
crossed — 14, **7**, 3, 1 days out of the box, and the shipped example adds 30.

Validation is **reported, not enforced**: an expired certificate would abort a strict handshake,
and its expiry date is precisely what you need to see. A chain that fails to validate for some
other reason (self-signed, missing intermediate) raises a separate "not trusted" alert.

### Docker container health

Polls the Docker socket every 30 seconds for `HEALTHCHECK` status, stopped containers, and
containers that disappear entirely.

Containers are tracked by **name, not id** — `docker compose up` replacing a container is a
deploy, not an incident. An unhealthy container has to fail two consecutive polls before it
alerts, so an ordinary restart stays quiet. If watchcat cannot reach the socket at all, that
raises its own critical alert: being blind is worse than any single unhealthy container.

Containers on other servers can be watched too — see [the agent](#the-agent) below.

### Server resources

Disk usage per filesystem, CPU, memory, and load, every 60 seconds. Disk alerts at 80% and 90%
by default; CPU and memory have to stay high for five minutes before they say anything, because
a deploy that pins every core for twenty seconds is not an incident.

Three things it gets right that are easy to get wrong:

- **Disk percentages match `df`.** ext4 reserves ~5% of the blocks for root; counting those as
  usable reports 95% on a disk that is genuinely full.
- **Memory is based on `MemAvailable`, not free memory.** Every healthy Linux box looks nearly
  out of free memory, because the page cache is doing its job.
- **CPU is a delta between two polls**, and never one taken across a gap where the host was
  unreachable — an average over minutes nobody measured is not a measurement.

### The agent

To watch a machine watchcat does not run on, that machine runs **one** container:
`watchcat-agent`. It reports container health *and* CPU, memory and disk over a single
read-only endpoint — it replaces the Docker socket proxy rather than joining it.

```yaml
# on the watched host
services:
  watchcat-agent:
    image: ghcr.io/your-org/watchcat-agent:latest
    environment:
      WATCHCAT_AGENT_TOKEN: ${WATCHCAT_AGENT_TOKEN}
    ports:
      - '10.0.0.11:9797:9797'      # an address only watchcat can reach
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock:ro
      - /:/host:ro
```

```yaml
# watchcat.yml on the watchcat server
hosts:
  - name: app-a
    agentUrl: http://10.0.0.11:9797
    token: ${WATCHCAT_AGENT_TOKEN_APP_A}
```

A private address and a token is the whole security model, the same bargain `node_exporter`
makes — and the payload here is read-only by construction. If the two machines only meet over
the public internet, put it behind a reverse proxy you already run, or a VPN;
[security.md](docs/security.md#reaching-it-safely) has both.

The agent holds no policy. It returns raw facts and every rule — which containers matter, which
mount points to watch, every threshold — stays in `watchcat.yml` on the watchcat server, so
changing one never means redeploying an agent. It exposes exactly two GET routes and nothing
that can start, stop or exec into anything, and it refuses to start without a token.

Host resources for the machine watchcat itself runs on need no agent: `/proc` is already the
host's. A bare Docker daemon or socket proxy (`url:` instead of `agentUrl:`) still works and
still reports containers, but it can never report resources — the Docker API has no endpoint
for filesystem usage or host CPU. The reasoning is in
[docs/decisions/0002-host-agent.md](docs/decisions/0002-host-agent.md).

### Request counts per container

Reads the access log nginx already writes. watchcat is **not** in the request path, so it cannot
take your site down, and there is nothing to fail over.

Requests are matched to targets by `Host`, by upstream address, or by path prefix, then
aggregated into one-minute buckets with 4xx/5xx counts and p95 latency. Optional rules alert on
error rate, volume spikes, and a target that normally receives traffic going silent.

For a server watchcat does not run on, the agent serves the log too — one more reason it is the
only thing a watched host installs. It ships the bytes and nothing else, so the parsing stays
here and nginx, Apache or anything else that appends to a file all work.

### Reading a past date

The dashboard's header carries a range picker. Pick a start and an end day — or `Today`, `7d`,
`30d`, or the arrows to step the window back — and **request traffic, the host charts and the
alert feed** show those days instead of the rolling window, and stop polling. The range lives in
the URL (`?from=2026-09-01&to=2026-09-09`), so a window worth talking about can be pasted to
someone else, and Back returns to the one before it. `Live` returns to the present.

Certificates, container state and the host meters keep no history — each is a single row that is
overwritten on every check — so those panels go on showing the current state, and the banner
under the header says so. How far back a range can reach is what retention allows: 30 days of
traffic (`traffic.retentionDays`), 14 days of resource samples (`system.retentionDays`), 90 days
of alerts and container events.

The same window is a query parameter on the API, as `YYYY-MM-DD` (a UTC day) or a full instant:

```bash
curl 'localhost:8080/api/traffic?from=2026-09-01&to=2026-09-09'
curl 'localhost:8080/api/traffic/summary?from=2026-09-01&to=2026-09-09'
curl 'localhost:8080/api/system/history?from=2026-09-01&to=2026-09-09'
curl 'localhost:8080/api/alerts?from=2026-09-01&to=2026-09-09&limit=200'
curl 'localhost:8080/api/containers/events?from=2026-09-01&to=2026-09-09'
```

Both bounds are required together, the end day is included whole, and a range may not span more
than 92 days. The dashboard sends instants rather than dates, so a day means the viewer's day
whatever zone the server keeps.

### Acting from Discord, and DNS failover — optional

With a Discord bot in place of a webhook, each alert arrives with **Mute** buttons (and
**Forget** for a container that is gone for good), and an incident's repeats collect in one
thread that is cleaned up when it recovers.

If a site has a standby server, watchcat can also move its DNS record in Route53 when the
containers behind it stay down: `suggest` posts a **Switch to DR** button, `auto` switches and
tells you. Switching back is always a person's call. Both are off by default; see
[Discord buttons](docs/configuration.md#discord-buttons) and
[failover](docs/configuration.md#failover).

## Quick start

```bash
git clone https://github.com/your-org/watchcat.git
cd watchcat

cp watchcat.example.yml watchcat.yml   # what to watch
cp .env.example .env                   # where to send alerts

docker compose up -d
```

Open <http://localhost:8080>. The port is published on loopback only, because there is no
authentication — see [Security](#security) for reaching it from elsewhere.

### 1. Where alerts go

Put at least one webhook in `.env`:

```bash
SLACK_WEBHOOK_URL=https://hooks.slack.com/services/...
DISCORD_WEBHOOK_URL=https://discord.com/api/webhooks/...
```

- **Slack** — create an app → Incoming Webhooks → add one to a channel → copy the URL.
- **Discord** — channel → Edit Channel → Integrations → Webhooks → New Webhook → Copy URL.

Press **Test alert** in the dashboard to confirm delivery *before* you depend on it.

With no webhook configured, watchcat still records everything and shows it in the dashboard — it
just cannot reach you, and says so at startup.

### 2. What to watch

```yaml
# watchcat.yml
ssl:
  warnDays: [30, 14, 7, 3, 1]
  targets:
    - shop.example.com
    - api.example.com

docker:
  include: ['*']
  exclude: ['watchcat-*']
```

That covers certificates and container health. Apply with `docker compose restart api`.

### 3. Request counts — optional

This one needs a line in your nginx config, because watchcat reads the log rather than proxying
traffic. Full instructions: **[docs/nginx.md](docs/nginx.md)**.

Add to the `http { }` block:

```nginx
log_format watchcat escape=json
  '{"time":"$time_iso8601","host":"$host","method":"$request_method","uri":"$uri",'
  '"status":"$status","bytes":"$body_bytes_sent","rt":"$request_time","upstream":"$upstream_addr"}';

access_log /var/log/nginx/watchcat.log watchcat;
```

Reload with `nginx -t && nginx -s reload`, then:

```yaml
traffic:
  enabled: true
  accessLogPath: /logs/watchcat.log
  format: json
  targets:
    - name: shop-web
      hosts: ['shop.example.com']
    - name: shop-api
      upstreams: ['172.18.0.4:3000']
      alerts:
        errorRatePercent: 5
        minRequests: 20
```

If your nginx logs live outside `/var/log/nginx`, change that mount in `docker-compose.yml`.

You can also run against stock `combined` with **no nginx changes at all** — you lose host and
upstream matching and latency, but keep request counts. See the docs.

## How it decides to bother you

An alert is tied to a **condition**, not to a check. This is the part most homegrown monitoring
gets wrong, so it is worth stating plainly:

| Situation                                                            | What happens                                                   |
| -------------------------------------------------------------------- | -------------------------------------------------------------- |
| Condition fires for the first time                                   | Notified immediately                                           |
| Still firing, nothing changed                                        | Repeated every 30 min if critical, every 3 days if warning      |
| Still firing, but **worse** — 14 days left → 7, `running` → `exited` | Notified immediately; escalation is news, not a repeat         |
| Muted from the dashboard                                             | Silent until the mute expires; the check keeps running          |
| Stops firing                                                         | Resolved, with a recovery notice if the original was announced |

So a certificate quietly counting down does not page you daily, but crossing each threshold does.
A container flapping through a restart does not alert at all.

A critical you have seen and cannot deal with right now can be **muted** from the alert feed for
1h / 8h / 24h / 7d. Nothing is sent for it while it is muted, it stays in the dashboard with the
time left on the mute, and the mute always expires — a silenced critical that never comes back is
how an outage gets missed.

Traffic rules are evaluated once per minute, and only once that minute has been fully read — the
tail of a minute can still be arriving several seconds after the clock rolls over, and judging
early would miss a burst confined to the last seconds of a minute.

Full reference: **[docs/configuration.md](docs/configuration.md)**.

## Architecture

```
                          ┌───────────────┐
  nginx access log ───────┤               │
  /var/run/docker.sock ───┤               │─→ SQLite ─→ dashboard (Next.js)
  TLS handshakes ─────────┤  watchcat api │
  /proc, statfs ──────────┤   (NestJS)    │─→ Slack / Discord
                          │               │
  watchcat-agent ─────────┤               │
  (one per other host)    └───────────────┘
```

- **`apps/api`** — NestJS 12 (ESM), Prisma 7, SQLite. Four independent collectors feeding a
  shared alert router. Each collector fails on its own without taking the others down.
- **`apps/agent`** — the single process a watched host runs. Plain Node HTTP, no framework;
  serves one snapshot and holds no state or policy.
- **`apps/web`** — Next.js 16 dashboard. It proxies `/api/*` to the API at runtime, so there is
  one published port, no CORS configuration, and no API URL baked into the client bundle.
- **`packages/host-metrics`** — the `/proc` and `statfs` reader, shared by the api and the agent
  so both compute a percentage the same way.

**SQLite is deliberate.** The whole promise is that this starts with one command, and a separate
database container would undo that. Write volume is a few dozen rows per minute. Moving to
MySQL or Postgres later is a provider change plus a fresh migration.

## Non-goals

Being clear about what this will never be saves everyone time:

- **Fleet discovery.** You name every host in a file. There is no service discovery, no
  federation, and no auto-registration — it polls a handful of machines you listed. TLS expiry
  and request counts stay per-server.
- **A metrics platform.** Resource history is kept for 14 days to draw the dashboard charts and
  to judge thresholds, and that is the whole of it: no custom metrics, no query language, no
  per-container resource stats, no long retention.
- **A general alerting router.** No paging schedules, escalation policies, or on-call rotation.
- **Authentication.** See below.

If you need any of those, you have outgrown watchcat — reach for Prometheus + Grafana, Netdata,
or a hosted service. Uptime Kuma is a good neighbour if you want uptime checks with a UI to
manage targets; watchcat's targets live in a file you can keep in git.

## Security

**There is no authentication. Do not expose it to the internet.** By default the dashboard is
published on `127.0.0.1` only: reach it over an SSH tunnel, or put nginx with basic auth in
front of it. To publish it on every interface instead, opt in explicitly:

```bash
# .env
WATCHCAT_BIND=0.0.0.0
```

The Docker socket mount is effectively root on the host, even mounted `:ro`. A filtering
socket-proxy alternative is documented in **[docs/security.md](docs/security.md)**.

Nothing leaves your network except what you configure: HTTPS to Slack/Discord, a TLS handshake
to each host you list, and Route53 API calls if you turn on DNS failover. No telemetry. The
full list is in [docs/security.md](docs/security.md#what-leaves-your-network).

## Development

```bash
pnpm install
pnpm --filter @watchcat/api exec prisma migrate deploy

pnpm dev     # api on :4000, dashboard on :3000
pnpm test
pnpm lint
```

Requires Node 20+ and pnpm 10. The API is ESM-only (NestJS 12), so relative imports carry `.js`
extensions.

| Command      | What it does                                                          |
| ------------ | --------------------------------------------------------------------- |
| `pnpm dev`   | Both apps in watch mode                                               |
| `pnpm test`  | Unit tests for every package (vitest)                                 |
| `pnpm lint`  | eslint + prettier on the API, biome on the web app, `tsc` on the rest |
| `pnpm build` | Production build of every package                                     |

### Deploying

Two scripts, because the two halves go to different machines:

```bash
./web-build.sh my-server       # api + dashboard -> the watchcat server
./agent-build.sh app-a app-b   # the agent -> every watched host
```

Both cross-build for the target's architecture and stream the image over SSH, so the servers
never build and no registry is needed. Once the agent image is published, watched hosts can
`docker compose pull` instead.

## Contributing

Issues and pull requests are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md). To report a
vulnerability, follow [SECURITY.md](SECURITY.md) instead of opening an issue.

## Known limitations

- No authentication on the dashboard or API.
- Request counting reads an access log file. Another server's log is reached only through
  `watchcat-agent` on that server; there is no syslog or network log intake.
- Resources on another machine need `watchcat-agent` there; a socket proxy cannot report them.
- The agent speaks plain HTTP with a bearer token. Keep it on a network you trust, or put a TLS
  terminator in front.
- The API image is \~860 MB; most of it is the Prisma CLI needed to run migrations at startup.
- Configuration is reloaded on restart, not on file change.

## Licence

[MIT](LICENSE).
