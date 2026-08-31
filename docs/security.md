# Security notes

watchcat is built for a private network. It has **no authentication** — do not publish port
8080 to the internet.

## Put it behind something

Bind the dashboard to localhost and reach it over SSH:

```yaml
# docker-compose.yml
ports:
  - '127.0.0.1:8080:3000'
```

```bash
ssh -L 8080:localhost:8080 you@your-server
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

and in `watchcat.yml`:

```yaml
docker:
  socketPath: ''      # ignored when DOCKER_HOST is set
```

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
