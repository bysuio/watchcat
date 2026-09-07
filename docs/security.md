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

## Remote hosts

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

The API container runs as root so it can read the Docker socket and nginx's log directory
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

Only what you configure: HTTPS to Slack and/or Discord for notifications, and a TLS handshake
to each host in `ssl.targets`. There is no telemetry and no other outbound traffic.

Alert messages contain hostnames, container names, and request counts. If those are sensitive,
they are sensitive in your Slack workspace too.
