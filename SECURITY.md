# Security policy

## Reporting a vulnerability

Please report security problems privately, not in a public issue. Use GitHub's
**Report a vulnerability** button on the repository's **Security** tab, which opens a private
advisory that only the maintainers can read.

Include what you can of the following:

- the affected component: `apps/api`, `apps/web`, `apps/agent` or `packages/host-metrics`
- the version or commit you tested
- steps to reproduce, and what an attacker gains

You should get a first reply within a week. Fixes are released from `main`; there are no
long-lived release branches to backport to.

## What counts as a vulnerability

watchcat has **no authentication by design**. The dashboard and API are meant to be reachable
only from loopback, an SSH tunnel or a reverse proxy with its own login, as described in
[docs/security.md](docs/security.md). So "anyone who can reach port 8080 can read the dashboard"
is expected behaviour, not a vulnerability.

These are in scope, for example:

- a way for a web page the operator visits to change watchcat's state, such as switching DNS
  or muting an alert, despite the dashboard's cross-site checks
- reading or changing anything through `watchcat-agent` without its token, or doing more than
  its two read-only routes allow even with the token
- leaking a webhook URL, bot token, agent token or cloud credential into logs, the dashboard
  or alert messages
- anything that lets the contents of a monitored log line or container label run code or
  break out of the data it belongs to

The deployment guidance itself — the Docker socket mount, running as root, what leaves your
network — is in [docs/security.md](docs/security.md).
