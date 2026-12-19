# Contributing to watchcat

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

## Setting up

```bash
pnpm install
pnpm --filter @watchcat/api exec prisma migrate deploy
pnpm dev     # api on :4000, dashboard on :3000
```

Node 20+ and pnpm 10 are required. The API is ESM-only (NestJS 12), so relative imports carry
`.js` extensions. The web app uses biome; the API uses eslint and prettier.

## Design decisions

Larger choices are recorded in [docs/decisions](docs/decisions). If a change reverses one of
them, say so in the pull request and update or supersede the record.

## Security issues

Please do not open a public issue for a vulnerability. See [SECURITY.md](SECURITY.md).
