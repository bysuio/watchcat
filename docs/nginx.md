# Counting requests from nginx

watchcat does not sit in front of your traffic. It reads the access log nginx already writes,
so nothing is in the request path and watchcat going down cannot take your site down.

## Let the agent write it out for you

On a host running `watchcat-agent`, one command prints the block to paste with that host's real
paths already filled in:

```bash
docker exec watchcat-agent watchcat-setup
```

It reads the container list and each container's mounts to work out which web server is running
and where its config and logs live, then prints the file to create, the reload command, and the
`WATCHCAT_AGENT_ACCESS_LOG` value to set. It only prints — the agent never writes a web server's
configuration or reloads it, because a monitoring agent that can take the site down is a worse
trade than ten lines of copy-paste.

The rest of this page is the same thing by hand.

### What it can and cannot set up

| Server | |
|---|---|
| nginx | Full — host matching, upstream, p95 latency |
| Apache | Everything except latency: `%T` is whole seconds and `%{ms}T` is milliseconds, neither of which watchcat reads. Request counts, error rates, bytes and host matching all work |
| Caddy | **Not supported.** Its JSON encoder has fixed field names and core Caddy cannot rename them |
| Traefik | **Not supported.** Access-log fields can be selected but not renamed |

Caddy and Traefik affect request counting only — container health and host resources work on
those hosts like any other.

## 1. Add the log format

Put this in the `http { }` block of `/etc/nginx/nginx.conf`:

```nginx
log_format watchcat escape=json
  '{'
    '"time":"$time_iso8601",'
    '"host":"$host",'
    '"method":"$request_method",'
    '"uri":"$uri",'
    '"status":"$status",'
    '"bytes":"$body_bytes_sent",'
    '"rt":"$request_time",'
    '"upstream":"$upstream_addr"'
  '}';

access_log /var/log/nginx/watchcat.log watchcat;
```

Every value is quoted on purpose: an empty `$upstream_addr` on a request nginx served itself
would otherwise produce `"upstream":` and break the JSON for that line.

`escape=json` is required — without it a quote or backslash in a URI corrupts the line.

Reload nginx:

```bash
nginx -t && nginx -s reload
```

This is an **additional** log. Your existing `access_log` keeps working untouched.

## 2. Point watchcat at it

```yaml
traffic:
  enabled: true
  accessLogPath: /logs/watchcat.log
  format: json
```

`/logs` is where `docker-compose.yml` mounts your nginx log directory:

```yaml
- /var/log/nginx:/logs:ro
```

## 3. Map requests to containers

A target matches a request when **any** of its rules match.

```yaml
traffic:
  targets:
    - name: shop-web
      hosts: ['shop.example.com', '*.shop.example.com']

    - name: shop-api
      upstreams: ['172.18.0.4:3000']

    - name: admin
      pathPrefix: ['/admin']
```

| Rule | Matches against | Globs |
|---|---|---|
| `hosts` | `$host` — the `Host` header | yes (`*`) |
| `upstreams` | `$upstream_addr` — the backend that answered | yes (`*`) |
| `pathPrefix` | the request path, query string stripped | no, literal prefix |

**Matching by host is the one to reach for first.** It survives container restarts, whereas a
container's IP does not.

If you must match by upstream, find the current address:

```bash
docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' shop-api
```

and allow the whole subnet so a restart does not silently stop matching:

```yaml
upstreams: ['172.18.0.*:3000']
```

Requests that match nothing are counted under `_unmatched`, so a rule that never fires shows up
in the dashboard as traffic piling into that bucket instead of vanishing.

## Without changing your nginx config

```yaml
traffic:
  enabled: true
  accessLogPath: /logs/access.log
  format: combined
```

Stock `combined` has no `$host`, no `$upstream_addr` and no `$request_time`. So:

- `hosts` and `upstreams` rules can never match — use `pathPrefix`
- the p95 latency chart stays empty

Request counts, status codes and bytes all still work.

## Log rotation

Both styles are handled with no configuration: rename-and-reopen (a new inode) and
`copytruncate` (the file shrinks). watchcat notices either on its next poll and follows the new
file from its start.

## Checking it works

The dashboard header shows `N of M lines parsed`. If M is climbing and N is not, the format
setting does not match the file — watchcat also logs this explicitly:

```bash
docker compose logs api | grep -i traffic
```
