# Configuration reference

One file: `watchcat.yml`, mounted at `/etc/watchcat/watchcat.yml`. Start from
`watchcat.example.yml`. Every section and key is optional; the defaults below apply when a key
is absent. **Changes take effect on restart** (`docker compose restart api`).

## Environment substitution

`${VAR}` and `${VAR:-fallback}` are replaced from the environment. A `${VAR}` that resolves to
nothing removes its key — and a section left empty by that removal disappears too. That is why
this means "Slack is off" rather than "invalid URL":

```yaml
alerts:
  slack:
    webhookUrl: ${SLACK_WEBHOOK_URL}   # unset -> no slack section at all
```

Keep secrets in `.env`, not in `watchcat.yml`.

## `alerts`

| Key | Default | Meaning |
|---|---|---|
| `slack.webhookUrl` | — | Slack Incoming Webhook URL |
| `discord.webhookUrl` | — | Discord channel webhook URL |
| `cooldownMinutes` | `30` | Minimum gap before a still-firing condition is announced again. `0` announces once only. |
| `notifyRecovery` | `true` | Send a follow-up when something recovers |

Both channels can be set; each notification goes to both. With no channel set, alerts are still
recorded and shown in the dashboard — watchcat logs a warning at startup so this is not silent.

### When a notification is actually sent

A condition is identified by a **fingerprint** (for example `ssl:api.example.com:443:expiry`).

- First time it fires → sent immediately.
- Still firing, same **state** → silent until `cooldownMinutes` has passed.
- Still firing, **state changed** (14 days left → 7 days left; `running` → `exited`) → sent
  immediately. An escalation is news, not a repeat.
- Stops firing → resolved, and a recovery notice is sent if the original was.

This is why a certificate quietly counting down does not notify you every day, but crossing
each threshold does.

### Clearing the history

Resolved alerts stay in the dashboard feed until you remove them: the **×** on one entry, or
**Clear resolved** for all of them (`DELETE /api/alerts/:id` and `DELETE /api/alerts/resolved`).
An alert that is still active cannot be dismissed — the stored row is what tells watchcat the
incident is already known, so deleting it would only bring the alert, and the notification,
straight back on the next poll. Fix the cause, or **Forget** a container you removed on
purpose, and it resolves itself. Resolved alerts older than 90 days are pruned automatically.

## `ssl`

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | |
| `schedule` | `'0 9 * * *'` | Cron expression, evaluated in `timezone` |
| `timezone` | `UTC` | e.g. `Asia/Seoul` |
| `warnDays` | `[14, 7, 3, 1]` | Alert as each threshold is crossed |
| `criticalDays` | `3` | At or below this, severity is critical rather than warning |
| `timeoutMs` | `10000` | TLS connect timeout |
| `targets` | `[]` | Hosts to check |

A target is a bare string or an object:

```yaml
targets:
  - example.com                # port 443
  - example.com:8443
  - host: 10.0.0.20            # dial an IP...
    port: 443
    serverName: mail.example.com   # ...but send this SNI name
```

watchcat connects with certificate validation **reported rather than enforced**, because an
already-expired certificate would abort the handshake — and its expiry date is the thing you
need to see. A chain that does not validate for some other reason (self-signed, missing
intermediate) raises a separate "not trusted" alert.

A check also runs a few seconds after startup, so the dashboard is never empty while you wait
for the first cron.

## `docker`

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | |
| `socketPath` | `/var/run/docker.sock` | Used when `hosts` is empty. Ignored while the `DOCKER_HOST` environment variable is set (see [security.md](./security.md)) |
| `hosts` | `[]` | Daemons to poll instead of `socketPath`, each `{ name, url }`. See below |
| `intervalSeconds` | `30` | |
| `include` | `['*']` | Container names, `*` glob |
| `exclude` | `[]` | Wins over `include` |
| `failuresBeforeAlert` | `2` | Consecutive bad polls before alerting |
| `treatNoHealthcheckAsOk` | `true` | Set `false` to also flag containers with no `HEALTHCHECK` |

A container is **not ok** when it is not running, or its `HEALTHCHECK` reports `unhealthy`.
`starting` counts as fine.

Containers are tracked by **name**, not id, so `docker compose up` replacing a container is not
reported as one disappearing. A container that really does vanish raises an alert; use
**Forget** in the dashboard to stop tracking one you removed deliberately.

If watchcat cannot reach the Docker socket at all it raises its own critical alert — being
blind is worse than any single unhealthy container.

### Containers on other servers

`hosts` lets one watchcat poll several Docker daemons, for example the application servers it
is not running on:

```yaml
docker:
  hosts:
    - name: app-1
      url: tcp://10.0.0.11:2375
    - name: app-2
      url: tcp://10.0.0.12:2375
    - name: local                     # the socket mounted into watchcat itself, if you want it too
      url: unix:///var/run/docker.sock
```

`url` accepts `unix://`, `tcp://` (plain HTTP, port 2375 by default) and `https://` (port 2376).
`include`/`exclude` apply on every host. Each host is polled independently: one being unreachable
raises its own "cannot reach the Docker daemon on app-1" alert and does not stop the others.

Containers are then identified as `host/name` — `app-1/web` in the dashboard, in alerts and in
the **Forget** API — so two servers each running a `web` container stay apart. Without `hosts`
nothing changes: containers keep their bare names and the stored host is `local`.

Never expose a Docker daemon's TCP port to the internet: it is root on that server. Put
`tecnativa/docker-socket-proxy` in front of it on the application server and bind it to a
private network only — [security.md](./security.md#remote-hosts) has the compose snippet.

## `traffic`

See [nginx.md](./nginx.md) for the log format and matching rules.

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `false` | |
| `accessLogPath` | `/logs/access.log` | Path **inside the container** |
| `format` | `json` | `json` or `combined` |
| `retentionDays` | `30` | Per-minute rows older than this are deleted |
| `captureUnmatched` | `true` | Count non-matching requests under `_unmatched` |
| `targets` | `[]` | |

Per-target alert rules, all optional:

| Key | Meaning |
|---|---|
| `errorRatePercent` | Alert when 5xx exceeds this share of a one-minute bucket |
| `minRequests` (default `20`) | Ignore the rule below this many requests, so one failed request at 03:00 is not a 100% error rate |
| `maxRequestsPerMinute` | Alert on a volume spike |
| `noTrafficMinutes` | Alert when a target that normally receives traffic goes silent |

Traffic is aggregated into one-minute buckets in memory and written every 15 seconds, including
the minute still filling — the dashboard is live, not a minute behind. Alert rules are evaluated
once per bucket, after that minute is over.

## Storage

SQLite, in the `watchcat-data` volume. Retention is enforced every six hours: traffic buckets
past `retentionDays`, and container events and resolved alerts past 90 days.

To start over:

```bash
docker compose down
docker volume rm watchcat_watchcat-data
docker compose up -d
```
