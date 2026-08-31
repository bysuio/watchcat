# watchcat

Self-hosted monitoring for a single on-premise server. It watches three things and tells you
when one of them breaks:

- **TLS certificate expiry** — warns as each threshold is crossed (7 days by default, and 30/14/3/1)
- **Docker container health** — `HEALTHCHECK` status, stopped containers, containers that vanish
- **Request counts per container** — read from the nginx access log, with 4xx/5xx and p95 latency

Alerts go to Slack and/or Discord. There is a dashboard, but you are not expected to sit and
watch it.

> Not a Prometheus replacement. No agents, no exporters, no scrape config, no time-series
> database. One `docker compose up`, one YAML file, one SQLite file.

## Setup

```bash
git clone https://github.com/YOUR_ORG/watchcat.git
cd watchcat

cp watchcat.example.yml watchcat.yml   # what to watch
cp .env.example .env                   # where to send alerts

docker compose up -d
```

Open <http://localhost:8080>.

### 1. Where alerts go

Put at least one webhook in `.env`:

```bash
SLACK_WEBHOOK_URL=https://hooks.slack.com/services/...
DISCORD_WEBHOOK_URL=https://discord.com/api/webhooks/...
```

- **Slack** — create an app, enable Incoming Webhooks, add one to a channel, copy the URL.
- **Discord** — channel → Edit Channel → Integrations → Webhooks → New Webhook → Copy URL.

Press **Test alert** in the dashboard to confirm it works before you rely on it.

With no webhook set, watchcat still records everything and shows it in the dashboard — it just
cannot reach you.

### 2. What to watch

Edit `watchcat.yml`:

```yaml
ssl:
  warnDays: [30, 14, 7, 3, 1]
  targets:
    - shop.example.com
    - api.example.com

docker:
  include: ['*']
  exclude: ['watchcat-*']
```

That is enough for certificates and container health. Restart to apply:
`docker compose restart api`.

### 3. Request counts (optional)

This one needs a line in your nginx config, because watchcat reads the log nginx writes rather
than sitting in the request path. Full instructions: **[docs/nginx.md](docs/nginx.md)**.

Short version — add to the `http { }` block:

```nginx
log_format watchcat escape=json
  '{"time":"$time_iso8601","host":"$host","method":"$request_method","uri":"$uri",'
  '"status":"$status","bytes":"$body_bytes_sent","rt":"$request_time","upstream":"$upstream_addr"}';

access_log /var/log/nginx/watchcat.log watchcat;
```

then `nginx -t && nginx -s reload`, and in `watchcat.yml`:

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

If your nginx logs live somewhere other than `/var/log/nginx`, change that path in
`docker-compose.yml`.

You can also run with stock `combined` and no nginx changes at all — you lose host/upstream
matching and latency, but keep request counts. See the docs.

## How it decides to bother you

An alert is tied to a **condition**, not to a check. A condition that is still true does not
re-notify every 30 seconds; a condition that gets *worse* notifies immediately.

- Certificate at 14 days → one alert. Still 14 days tomorrow → silence. Drops to 7 → new alert.
- Container unhealthy → alerted after 2 consecutive bad polls, so an ordinary restart is not an
  incident. Recovers → a recovery notice.
- 5xx rate above the threshold → alerted once, then at most once per `cooldownMinutes`.

Details in [docs/configuration.md](docs/configuration.md).

## What it looks like

The dashboard is read-only apart from three buttons (check now, poll now, test alert). It shows
certificate expiry with days remaining, every watched container with state and uptime, request
volume with errors and p95 latency, and the alert history.

Everything it shows comes from `watchcat.yml`. There is no separate UI state to keep in sync,
and the file can live in your own git repo.

## Requirements

- Docker and Docker Compose
- nginx, only for the request-counting feature

## Security

No authentication. Do not expose it to the internet — bind it to localhost, or put it behind
nginx with basic auth. The Docker socket mount is effectively root on the host; a filtering
proxy alternative is in [docs/security.md](docs/security.md).

## Development

```bash
pnpm install
pnpm --filter @watchcat/api exec prisma migrate deploy
pnpm dev          # api on :4000, dashboard on :3000
pnpm test
```

- `apps/api` — NestJS, Prisma, SQLite. Collectors for SSL, Docker and traffic; alert routing.
- `apps/web` — Next.js dashboard. Proxies `/api/*` to the API, so there is no CORS setup and no
  API URL in the client bundle.

## Licence

MIT
