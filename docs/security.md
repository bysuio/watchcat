# Security notes

watchcat is built for a private network. It has **no authentication** — do not publish port
8080 to the internet.

## Put it behind something

By default `docker-compose.yml` publishes the dashboard on loopback only
(`127.0.0.1:8080`), so nothing on the network can reach it. Reach it over SSH:

```bash
ssh -L 8080:localhost:8080 you@your-server
```

To publish on every interface — only do this on a network you trust — opt in from `.env`:

```bash
WATCHCAT_BIND=0.0.0.0
```

Or serve it through nginx with basic auth:

```nginx
server {
    listen 443 ssl;
    server_name watchcat.example.com;

    location / {
        auth_basic           "watchcat";
        auth_basic_user_file /etc/nginx/.htpasswd;
        proxy_pass           http://127.0.0.1:8080;
        proxy_set_header     Host $host;
    }
}
```

## The agent

`watchcat-agent` is the one process a watched host runs. It replaces the socket proxy below:
run one or the other, not both.

It is the *only* way to see CPU, memory and disk on a machine watchcat does not run on — those
numbers exist only inside that host's kernel, and no Docker or network protocol exposes them
(see [decisions/0002-host-agent.md](./decisions/0002-host-agent.md)).

### What it exposes

Two GET endpoints and nothing else:

| Route | Auth | Returns |
|---|---|---|
| `/health` | none | that the process is up, and its version |
| `/v1/snapshot` | `Authorization: Bearer <token>` | the container list, `/proc` counters, one `statfs()` per filesystem |
| `/v1/logs?offset=` | `Authorization: Bearer <token>` | raw access-log lines written since that byte offset |

`/v1/logs` serves bytes and nothing else — the agent never parses a line, which is what lets
one agent serve nginx, Apache, or anything else that appends to a file. It is off unless
`WATCHCAT_AGENT_ACCESS_LOG` names a file.

There is no route that starts, stops, execs into, or changes anything. That is the security
argument for the agent over a socket proxy: a proxy forwards the Docker API, so what a caller
can do is decided by the proxy's own filter list, and a mistake there is root on the host. The
agent has no such surface to misconfigure — the worst a stolen token buys is a read of the
container list and the disk usage.

### Deploying it

Two things: a token, and a port only watchcat can reach.

For request counting there is a third, and the agent will tell you what it is:
`docker exec watchcat-agent watchcat-setup` prints the web-server config to paste
([nginx.md](./nginx.md)). It prints only — it never writes that config or reloads the server.

```bash
openssl rand -hex 32
```

```yaml
# on the watched host
services:
  watchcat-agent:
    image: ghcr.io/your-org/watchcat-agent:latest
    container_name: watchcat-agent
    restart: unless-stopped
    environment:
      WATCHCAT_AGENT_TOKEN: '${WATCHCAT_AGENT_TOKEN:?run openssl rand -hex 32}'
    ports:
      # An address only watchcat can reach — a private subnet, a VPN interface, or 127.0.0.1
      # behind a reverse proxy. Never 0.0.0.0.
      - '10.0.0.11:9797:9797'
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock:ro
      - type: bind
        source: /
        target: /host
        read_only: true
        bind:
          propagation: rslave   # plain `- /:/host:ro` if Docker rejects this
```

```yaml
# watchcat.yml on the watchcat server
hosts:
  - name: app-a
    agentUrl: http://10.0.0.11:9797
    token: ${WATCHCAT_AGENT_TOKEN_APP_A}
```

Put the token in the watchcat server's `.env`, not in `watchcat.yml` — that file is meant to be
committable. If the variable is unset the key disappears, the agent answers `401`, and the alert
says so; it never fails quietly.

`rslave` brings the host's other disks in with the root filesystem. Where `/` is a private mount
— Docker Desktop, some minimal images — Docker refuses it with *"path / is mounted on / but it
is not a shared or slave mount"*; use `- /:/host:ro` there and the root filesystem is still
measured.

The image is built for `linux/amd64` and `linux/arm64`. To build and ship it yourself instead —
for a host that cannot build, which is most of them, since `pnpm install` OOMs on a 1 GB box:

```bash
./agent-build.sh app-a              # an ~/.ssh/config alias, or user@host
./agent-build.sh app-a app-b        # several at once
```

It reads each host's architecture, cross-builds, ships the image with a resumable transfer and
restarts the agent. `WATCHCAT_AGENT_DIR` (default `project/watchcat-agent`) says where that host's
compose file lives.

watchcat itself — the api and the dashboard — is deployed separately with `./web-build.sh`,
because it goes on one server while the agent goes on every watched host.

### Reaching it safely

**A private address plus the token is enough for most setups.** That is the same bargain
`node_exporter` and every other metrics agent makes, and here the payload is read-only and
low-value by construction.

What matters, in the order it matters:

1. **Bind the published port to one address.** `10.0.0.11:9797:9797`, not `9797:9797`.
   Docker's port publishing traverses the `DOCKER` chain via `PREROUTING`/`FORWARD`, so it
   **bypasses `INPUT`** — `ufw deny 9797` does not close a published port. The bind address is
   the control that actually works. To filter in iptables anyway, use the `DOCKER-USER` chain.
2. **Restrict it at the cloud firewall too**, if the address is reachable from outside: a
   security group / security list rule allowing the watchcat server's IP alone. That is enforced
   below the host, where Docker cannot bypass it.
3. **Keep the token.** It is the backstop for when rule 1 or 2 is wrong.

Everything past that is optional. The agent speaks plain HTTP, so a caller on the network path
could read the token and, with it, the container list. Over a private subnet or a VPN that is
nobody. Over the public internet it is a real if unlikely attacker, and there are two ways to
close it.

**Behind a reverse proxy you already run.** Bind the agent to loopback and let nginx terminate
TLS on a name it already serves. No new port, no new certificate, no new software:

```yaml
    ports:
      - '127.0.0.1:9797:9797'
```

```nginx
location /watchcat-agent/ {
    proxy_pass http://127.0.0.1:9797/;
    allow 203.0.113.10;    # the watchcat server, and nothing else
    deny all;
}
```

```yaml
agentUrl: https://app-a.example.com/watchcat-agent
```

`allow`/`deny` here is nginx's own, so the `INPUT`-bypass problem does not apply. Two details
that both fail silently:

- **Trailing slashes on both `location` and `proxy_pass`.** Without them the agent is asked for
  `/watchcat-agent/v1/snapshot` and answers `{"error":"No route for ..."}` with a 404.
- **`allow` matches the address nginx actually sees.** Behind another proxy, or where nginx is
  itself containerised and reached through Docker's NAT, that is the forwarder rather than the
  remote host. Check one line of `access.log` before trusting the rule.

**If your nginx runs in a container**, `127.0.0.1` inside it is the *container's* loopback, not
the host's. Put both on one Docker network and address the agent by service name instead — then
the agent publishes no port at all:

```yaml
    # agent: no `ports:` at all
    networks: [web]
```

```nginx
    proxy_pass http://watchcat-agent:9797/;
```

**Or a VPN.** WireGuard or Tailscale between the two machines, agent bound to the tunnel
address. Nothing listens on a public interface and the transport is encrypted, at the cost of
one more thing to run.

Certificate validation is Node's default, so a self-signed certificate in front of the agent is
rejected. Use a real one, or stay on plain HTTP over a private network.

### Why a token is required

The agent refuses to start without one. The socket proxy it replaces had no authentication at
all and leaned entirely on being bound to a private address — an assumption that is quietly
wrong the moment someone publishes the port on a public interface. Requiring a token means that
mistake costs a container listing rather than the host.

To run without one anyway, where everyone who can reach the port is already trusted, set
`WATCHCAT_AGENT_ALLOW_NO_AUTH=1`. The agent logs a warning on every start.

### Environment

| Variable | Default | Meaning |
|---|---|---|
| `WATCHCAT_AGENT_TOKEN` | — | Required. At least 16 characters |
| `WATCHCAT_AGENT_ALLOW_NO_AUTH` | — | `1` to start with no token |
| `WATCHCAT_AGENT_PORT` | `9797` | |
| `WATCHCAT_AGENT_BIND` | `0.0.0.0` | The container's interface; the published port decides real exposure |
| `WATCHCAT_HOST_ROOT` | `/host` | Where the host tree is bind-mounted |
| `WATCHCAT_AGENT_DOCKER` | — | `false` to report host resources only |
| `WATCHCAT_AGENT_ACCESS_LOG` | — | Access log to serve at `/v1/logs`. Unset serves none |
| `DOCKER_SOCKET` | `/var/run/docker.sock` | |

### Rotating the token

Update the agent's `.env` and `docker compose up -d`, then the watchcat server's `.env` and
`docker compose restart api`. In between, a poll or two fails with `403` and raises "Cannot read
resources from app-a"; it resolves itself once both sides match.

### Running it unprivileged

The agent only ever reads. It runs as root by default so the Docker socket is readable without
baking the host's `docker` gid into the image, but nothing stops you pinning it:

```yaml
watchcat-agent:
  user: '65534:65534'
  group_add:
    - '999'   # stat -c '%g' /var/run/docker.sock
```

Set `WATCHCAT_AGENT_DOCKER=false` and it needs no socket and no group at all.

## The Docker socket

watchcat mounts `/var/run/docker.sock` read-only and only ever lists and inspects containers.
But `:ro` limits nothing meaningful: **access to the Docker socket is root on the host**, and a
read-only mount still allows every API call.

If that is not acceptable, put a filtering proxy in front of it and let watchcat talk to that
instead:

```yaml
services:
  docker-socket-proxy:
    image: tecnativa/docker-socket-proxy
    environment:
      CONTAINERS: 1     # the only permission watchcat needs
      POST: 0           # no create/start/stop/exec
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock:ro
    restart: unless-stopped

  api:
    environment:
      DOCKER_HOST: tcp://docker-socket-proxy:2375
```

`docker.socketPath` in `watchcat.yml` is ignored while `DOCKER_HOST` is set, so it can stay as
it is. Note that `docker compose` forwards your whole `.env` into the container: a `DOCKER_HOST`
you keep there for the compose CLI itself applies to watchcat too, and usually points at a socket
that does not exist inside the container. watchcat logs a warning at startup whenever
`DOCKER_HOST` is in effect, so check `docker compose logs api` if container polling fails.

## Remote hosts, without the agent

> Superseded by [the agent](#the-agent), which covers containers *and* resources with one
> container instead of two. This still works and needs no config change.

The same proxy is what makes `docker.hosts` safe. Run it on each application server, bound to
an address only the watchcat server can reach — a private interface, a WireGuard or Tailscale
address, or a public one behind a firewall rule that allows watchcat's IP alone:

```yaml
# on the application server
services:
  docker-socket-proxy:
    image: tecnativa/docker-socket-proxy
    environment:
      CONTAINERS: 1
      POST: 0
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock:ro
    ports:
      - '10.0.0.11:2375:2375'   # private address only — never 0.0.0.0
    restart: unless-stopped
```

```yaml
# watchcat.yml on the watchcat server
docker:
  hosts:
    - name: app-1
      url: tcp://10.0.0.11:2375
```

The proxy answers only `GET /containers/*`, so a leaked address lets someone list your
containers, not start or exec into them. Without the proxy a plain `tcp://` daemon is root on
that server for anyone who can reach the port.

## Running as root

The dashboard container runs as the unprivileged `node` user. The API container runs as root so it can read the Docker socket and nginx's log directory
without baking your host's `docker` and `adm` group ids into the image. If you would rather it
did not, add the numeric gids from your host:

```yaml
api:
  user: '1000:1000'
  group_add:
    - '999'   # stat -c '%g' /var/run/docker.sock
    - '4'     # stat -c '%g' /var/log/nginx
```

## What leaves your network

Only what you configure: HTTPS to Slack and/or Discord for notifications (plus Discord's
gateway WebSocket when `alerts.discordBot` is set, so button presses can reach watchcat), a TLS
handshake to each host in `ssl.targets`, a request to each `hosts[].agentUrl` on your own
network, and, only when `failover` is on, calls to the AWS Route53 API. There is no telemetry
and no other outbound traffic. The agent itself makes no outbound connections
at all — watchcat polls it, never the reverse.

Alert messages contain hostnames, container names, mount points, disk sizes and request counts.
If those are sensitive, they are sensitive in your Slack workspace too.
