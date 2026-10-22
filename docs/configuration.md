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

## `hosts`

The machines to watch. Optional: leave it out and watchcat watches the machine it runs on,
exactly as it always has.

| Key | Default | Meaning |
|---|---|---|
| `name` | — | Shown in the dashboard, and prefixed to container names (`app-a/web`) |
| `agentUrl` | — | Base URL of a [watchcat-agent](#the-agent), e.g. `http://10.0.0.11:9797` |
| `token` | — | The agent's `WATCHCAT_AGENT_TOKEN` |
| `url` | — | A Docker daemon or socket proxy: `unix://`, `tcp://` (port 2375), `https://` (2376) |

A host names **one** transport, or neither:

```yaml
hosts:
  - name: app-a                        # containers AND resources, one connection
    agentUrl: http://10.0.0.11:9797
    token: ${WATCHCAT_AGENT_TOKEN_APP_A}
  - name: legacy                       # containers only — see below
    url: tcp://10.0.0.13:2375
  - name: watchcat-box                 # the machine watchcat runs on, read directly
```

**Only an agent can report CPU, memory and disk.** The Docker API has no endpoint for
filesystem usage or host CPU at all — `/info` gives total memory and core count, `/system/df`
gives Docker's own consumption, and neither is what fills up. A host reached over `url` shows
containers and nothing else. The reasoning is in
[decisions/0002-host-agent.md](./decisions/0002-host-agent.md).

Each host is polled independently: one being unreachable raises its own alert and does not stop
the others.

### The agent

`watchcat-agent` is the single process a watched host runs. It reports container health *and*
host resources over one read-only endpoint, replacing both a Docker socket proxy and a metrics
exporter. Deployment, the token, and what it exposes are in
[security.md](./security.md#the-agent).

The agent holds no policy. It returns raw facts — the container list, `/proc` counters, one
`statfs()` per filesystem — and every rule (`include`/`exclude`, `failuresBeforeAlert`,
thresholds) is applied on the watchcat server. Changing a threshold never means redeploying an
agent.

### Migrating from `docker.hosts`

`docker.hosts` still works and needs no edit. To move a host onto an agent, deploy the agent
there and change its entry:

```yaml
# before
docker:
  hosts:
    - name: app-a
      url: tcp://10.0.0.11:2375

# after
hosts:
  - name: app-a
    agentUrl: http://10.0.0.11:9797
    token: ${WATCHCAT_AGENT_TOKEN_APP_A}
```

The name is what identifies the machine, so its containers, history and alerts carry across the
switch. Setting both `hosts` and `docker.hosts` is accepted but `docker.hosts` is ignored, with
a warning in the log.

## `alerts`

| Key | Default | Meaning |
|---|---|---|
| `slack.webhookUrl` | — | Slack Incoming Webhook URL |
| `discord.webhookUrl` | — | Discord channel webhook URL |
| `discordBot.token` | — | Bot token, in place of `discord.webhookUrl`. Alerts then carry **Mute** and **Forget** buttons — see [Discord buttons](#discord-buttons). |
| `discordBot.channelId` | — | Channel the bot posts to, as a **quoted** string |
| `discordBot.allowedUserIds` | — | Users whose button presses act, as quoted strings. Required. |
| `cooldownMinutes.critical` | `30` | Minimum gap before a still-firing **critical** is announced again. `0` announces once only. |
| `cooldownMinutes.warning` | `4320` | Same, for **warnings** — every three days. |
| `notifyRecovery` | `true` | Send a follow-up when something recovers |
| `unreachableAfterSeconds` | `90` | How long a host must stay unreachable before it is paged. Shorter network drops pass without an alert. `0` pages the first failed poll. |

`cooldownMinutes` also accepts a bare number, which applies to both severities:

```yaml
alerts:
  cooldownMinutes: 30          # same gap for warnings and criticals
  # or
  cooldownMinutes:
    critical: 30
    warning: 4320
```

The two defaults differ because the two severities say different things. A critical is "go and
look now", and repeating it is the point. A warning is "this is drifting" — a disk at 81% will
still be at 81% in half an hour, and saying so forty-eight times a day is what teaches people to
mute the channel.

Both channels can be set; each notification goes to both. With no channel set, alerts are still
recorded and shown in the dashboard — watchcat logs a warning at startup so this is not silent.

### When a notification is actually sent

A condition is identified by a **fingerprint** (for example `ssl:api.example.com:443:expiry`).

- First time it fires → sent immediately.
- Still firing, same **state** → silent until the cooldown for its severity has passed.
- Still firing, **state changed** (14 days left → 7 days left; `running` → `exited`) → sent
  immediately. An escalation is news, not a repeat.
- Stops firing → resolved, and a recovery notice is sent if the original was.
- **Muted** → nothing is sent at all, whatever else happens. See below.

This is why a certificate quietly counting down does not notify you every day, but crossing
each threshold does.

### Muting one alert

For the critical you have already seen and are not going to fix this hour. The **bell** on an
active alert offers 1h / 8h / 24h / 7d (`POST /api/alerts/:id/mute` with `{"minutes": 60}`,
`DELETE /api/alerts/:id/mute` to lift it).

While a mute is in force nothing at all is sent for that incident — not the repeats, not an
escalation from warning to critical, not the recovery notice. Half-muting would make the badge
in the dashboard a lie. Everything else carries on as before: the check still runs, the row is
still updated, and the dashboard still shows the alert with the time left on the mute.

Two things a mute deliberately cannot do:

- **Last forever.** The longest is 30 days, and the dashboard offers a week. A critical that was
  silenced and then forgotten is exactly how an outage gets missed.
- **Outlive the incident.** Mutes live on the alert row, so when the condition resolves the mute
  goes with it. If the same thing fires again next week that is a new incident, and it announces
  itself. To silence a condition permanently, change its threshold or `exclude` it in the config
  — that is a decision, and it belongs in the file.

### Clearing the history

Resolved alerts stay in the dashboard feed until you remove them: the **×** on one entry, or
**Clear resolved** for all of them (`DELETE /api/alerts/:id` and `DELETE /api/alerts/resolved`).
An alert that is still active cannot be dismissed — the stored row is what tells watchcat the
incident is already known, so deleting it would only bring the alert, and the notification,
straight back on the next poll. Fix the cause, or **Forget** a container you removed on
purpose, and it resolves itself. Resolved alerts older than 90 days are pruned automatically,
and so is a container that has been missing for 90 days — its alert resolves with it.


### Discord buttons

With `discordBot` instead of `discord`, every alert arrives with **Mute 1h / 8h / 24h**, and a
container that has disappeared also gets **Forget**. They do what the same buttons in the
dashboard do. Recovery notices carry none, since there is nothing left to act on.

The bot keeps one outgoing connection to Discord and button presses arrive over it, so watchcat
still opens no port and the dashboard can stay on loopback. Only the users in `allowedUserIds`
can act; anyone else who presses gets a reply only they can see, and nothing changes.

Setting it up:

1. <https://discord.com/developers/applications> → **New Application** → **Bot** →
   **Reset Token**, and put the token in the server's `.env` as `DISCORD_BOT_TOKEN`.
   No privileged intents are needed; leave them all off.
2. **OAuth2** → **URL Generator**: scope `bot`, permissions **Send Messages**, **Embed Links**,
   **View Channel**. Open the URL and add the bot to your server.
3. Discord settings → **Advanced** → **Developer Mode** on. Then right-click the channel →
   **Copy Channel ID**, and your own name → **Copy User ID**.
4. In `watchcat.yml`, replace `discord:` with:

   ```yaml
   alerts:
     discordBot:
       token: ${DISCORD_BOT_TOKEN}
       channelId: '1300000000000000000'      # quoted: a bare number loses its last digits
       allowedUserIds: ['1200000000000000000']
   ```

   `discord` and `discordBot` together are refused, because every alert would be posted twice.

On start the log says `Connected to Discord as <bot name>.`. If the token is wrong it says the
token was rejected and stops reconnecting; fix it and restart.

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
| `hosts` | `[]` | Daemons to poll instead of `socketPath`, each `{ name, url }`. Superseded by the top-level [`hosts`](#hosts); see below |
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

> Prefer the top-level [`hosts`](#hosts). It takes the same `url`, and can also carry an
> `agentUrl` that reports CPU, memory and disk from the same machine. `docker.hosts` keeps
> working unchanged.

`docker.hosts` lets one watchcat poll several Docker daemons, for example the application
servers it is not running on:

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

## `system`

Disk, CPU and memory per host. Needs a host that can report them: one with an `agentUrl`, or the
machine watchcat itself runs on.

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | |
| `intervalSeconds` | `60` | |
| `retentionDays` | `14` | How long the history behind the dashboard charts is kept |
| `disk.include` | `['*']` | Mount points to watch, `*` glob |
| `disk.exclude` | `[]` | Wins over `include` |
| `disk.warnPercent` | `80` | |
| `disk.criticalPercent` | `90` | |
| `cpu.warnPercent` | `85` | |
| `cpu.criticalPercent` | `95` | |
| `cpu.forMinutes` | `5` | How long it must hold before alerting; `0` alerts at once |
| `memory.*` | same as `cpu` | |

Three details decide whether these numbers match the ones you would get by hand:

- **Disk percentages use `df`'s definition** — `used / (used + available)`. ext4 reserves about
  5% of the blocks for root, and those are neither usable nor counted by `df`. Dividing by the
  total instead would report ~95% on a disk that is genuinely full, and a 96% threshold would
  never fire.
- **Memory is based on `MemAvailable`, not `MemFree`.** Every healthy Linux box looks nearly out
  of free memory because the page cache is doing its job; `MemAvailable` is the kernel's own
  estimate of what a new allocation could actually get.
- **CPU is a delta between two polls**, so the first reading after a restart is blank rather
  than `0%` — and a reading is never taken across a gap where the host was unreachable, since
  averaging over minutes nobody measured is not a measurement.

CPU and memory must stay out of band for `forMinutes` before anything is sent: a deploy that
pins every core for twenty seconds is not an incident. Disk has no such window — a full disk
does not recover on its own, so waiting only delays the fix.

Crossing from warning into critical re-notifies immediately rather than waiting out
`alerts.cooldownMinutes`; the situation escalated, it is not a repeat. It also moves the alert
onto the critical cooldown, so from then on it repeats every 30 minutes rather than every three days.

### What is watched

Every real filesystem the host has is reported, and `disk.include`/`disk.exclude` decide which
are charted and alerted on. Pseudo-filesystems (`tmpfs`, `overlay`, `proc`, cgroups, squashfs
snaps) are dropped before they get that far, and a device mounted twice is counted once — as
`df` would.

For the machine watchcat runs on, disks need the bind mount in `docker-compose.yml`:

```yaml
- type: bind
  source: /
  target: /host
  read_only: true
  bind:
    propagation: rslave
```

CPU and memory work without it — `/proc/stat` and `/proc/meminfo` are not namespaced — but the
mount table and every `statfs()` call are, so without the mount the only filesystem in view is
the image's own overlay. watchcat logs a warning when it ends up with no filesystems to look at.

`rslave` is what carries the host's *other* mounts in; without it only the root filesystem is
measured and a separate `/data` disk goes unwatched. Some hosts — Docker Desktop, and anywhere
`/` is a private mount — reject it outright:

```
path / is mounted on / but it is not a shared or slave mount
```

There, use a plain `- /:/host:ro`. The root filesystem is still measured.

## `traffic`

See [nginx.md](./nginx.md) for the log format and matching rules.


### Where the log comes from

Two sources feed the same pipeline, and both hand over complete lines that watchcat then parses,
matches to targets, buckets and alerts on:

| Source | Set by | Use when |
|---|---|---|
| A local file | `traffic.accessLogPath` | nginx runs on the watchcat server itself |
| An agent | `WATCHCAT_AGENT_ACCESS_LOG` on that host | nginx runs on a machine watchcat watches |

**Do not run both against the same log.** Every request would be counted twice. Set
`accessLogPath: ''` to turn the local tailer off once the log arrives from an agent
([decisions/0003](./decisions/0003-agent-access-logs.md)).

The agent ships bytes and never parses them, so `traffic.format` still decides how to read a
line — one agent serves nginx, Apache, or anything else that appends to a file.

Targets are logical services, not machines: lines from every source land in the same target, so
two servers behind one name aggregate rather than splitting.

**On a restart watchcat attaches at the end of the file**, exactly as the local tailer does.
Requests logged while it was down are not counted — replaying them would re-aggregate minutes
that already hold finished rows and overwrite real history with a partial reading.

Migrating from a syslog pipeline: remove the forwarding first, then point the agent at the log.
Doing it the other way round double-counts for the overlap, and a short gap loses less than
corrupt buckets do.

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
past `traffic.retentionDays`, resource samples past `system.retentionDays`, and container
events, resolved alerts, and containers still `missing` past 90 days.

To start over:

```bash
docker compose down
docker volume rm watchcat_watchcat-data
docker compose up -d
```
