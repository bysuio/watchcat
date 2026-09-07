<h1 align="center">watchcat</h1>

<p align="center">
  <strong>Self-hosted monitoring for one on-premise server.</strong><br>
  TLS expiry, Docker container health, and per-container request counts — in one container, from one YAML file.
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

Most server monitoring is built for fleets. If you run **one box** — a VPS, an office server, a
rack in a closet — Prometheus plus Grafana plus Alertmanager plus exporters is four services and
a weekend to answer three questions:

1. Is a certificate about to expire?
2. Did a container die or go unhealthy?
3. How much traffic is each service actually getting, and is any of it failing?

watchcat answers exactly those three and stops. One `docker compose up`, one `watchcat.yml`, one
SQLite file. No agents, no exporters, no scrape config, no query language.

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

Containers on other servers can be watched too: list their daemons under `docker.hosts` and put
a read-only socket proxy in front of each one ([docs/configuration.md](docs/configuration.md#containers-on-other-servers)).

### Request counts per container

Reads the access log nginx already writes. watchcat is **not** in the request path, so it cannot
take your site down, and there is nothing to fail over.

Requests are matched to targets by `Host`, by upstream address, or by path prefix, then
aggregated into one-minute buckets with 4xx/5xx counts and p95 latency. Optional rules alert on
error rate, volume spikes, and a target that normally receives traffic going silent.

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
| Still firing, nothing changed                                        | Silent until `cooldownMinutes` (default 30)                    |
| Still firing, but **worse** — 14 days left → 7, `running` → `exited` | Notified immediately; escalation is news, not a repeat         |
| Stops firing                                                         | Resolved, with a recovery notice if the original was announced |

So a certificate quietly counting down does not page you daily, but crossing each threshold does.
A container flapping through a restart does not alert at all.

Traffic rules are evaluated once per minute, and only once that minute has been fully read — the
tail of a minute can still be arriving several seconds after the clock rolls over, and judging
early would miss a burst confined to the last seconds of a minute.

Full reference: **[docs/configuration.md](docs/configuration.md)**.

## Architecture

```
                    ┌──────────────┐
  nginx access log ─┤              │
  /var/run/docker.sock             │─→ SQLite  ─→ dashboard (Next.js)
  TLS handshakes  ──┤  watchcat api │
                    │  (NestJS)    │─→ Slack / Discord
                    └──────────────┘
```

- **`apps/api`** — NestJS 12 (ESM), Prisma 7, SQLite. Three independent collectors feeding a
  shared alert router. Each collector fails on its own without taking the others down.
- **`apps/web`** — Next.js 16 dashboard. It proxies `/api/*` to the API at runtime, so there is
  one published port, no CORS configuration, and no API URL baked into the client bundle.

**SQLite is deliberate.** The whole promise is that this starts with one command, and a separate
database container would undo that. Write volume is a few dozen rows per minute. Moving to
MySQL or Postgres later is a provider change plus a fresh migration.

## Non-goals

Being clear about what this will never be saves everyone time:

- **Fleets.** No agents, no federation. `docker.hosts` polls a handful of daemons you name; it
  is not discovery, and TLS expiry and request counts stay per-server.
- **A metrics platform.** No CPU/memory/disk time series, no custom metrics, no query language.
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

Nothing leaves your network except what you configure: HTTPS to Slack/Discord, and a TLS
handshake to each host you list. No telemetry.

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

| Command      | What it does                                       |
| ------------ | -------------------------------------------------- |
| `pnpm dev`   | Both apps in watch mode                            |
| `pnpm test`  | API unit tests (vitest)                            |
| `pnpm lint`  | eslint + prettier on the API, biome on the web app |
| `pnpm build` | Production build of both                           |

## Contributing

Issues and pull requests are welcome. A few things that make review quick:

- **Keep the diff to one concern.** A bug fix and a refactor in one PR takes three times as long
  to review.
- **A bug fix needs a test that fails without it.** The traffic aggregator in particular has had
  several subtle regressions; `apps/api/src/traffic/traffic.service.spec.ts` is where they get
  pinned down.
- **Run `pnpm lint && pnpm test` before pushing.**
- **Behaviour changes need a docs change.** `docs/configuration.md` is the reference; the
  README is the tour.

Good first issues: additional notifier channels (Telegram, generic webhook, SMTP), a
`docker-compose.override.yml` example for the socket-proxy setup, and trimming the API image
(the Prisma CLI pulls in \~110 MB of Studio dependencies that only the migration step needs).

<br />

## Known limitations

- No authentication on the dashboard or API.
- Request counting reads a local nginx log, so it covers the server watchcat runs on only.
- The API image is \~860 MB; most of it is the Prisma CLI needed to run migrations at startup.
- Configuration is reloaded on restart, not on file change.

## Licence

[MIT](LICENSE).
