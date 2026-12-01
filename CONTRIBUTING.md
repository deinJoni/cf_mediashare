# Contributing

Thanks for helping improve cf-mediashare. This file covers the dev loop and the conventions that keep the codebase coherent — for the full build plan see `DEVELOPMENT.md`, for product intent see `PRD.md`, for release/branch governance see `RELEASING.md`, and for vulnerability reports see `SECURITY.md`.

## Dev loop

Use Node.js 22+ and pnpm 10+. With nvm, `nvm use` selects Node 22, the repo's minimum supported major, from `.nvmrc`.

```bash
pnpm install
cp .dev.vars.example .dev.vars
pnpm migrate:local && pnpm seed:local
pnpm dev          # → http://localhost:8787 (web watch-build + wrangler dev, one origin)
```

Local identity is stubbed (`DEV_STUB_ACCESS`), so no Zero Trust setup is needed: you browse as `DEV_STUB_EMAIL` (`alice@example.com` matches the example seed). Sending `X-Dev-Stub-Email: <email>` on a request switches identity per-request — handy for exercising the permission matrix (alice is an admin in both groups; bob is a plain member of `family` only).

`pnpm run setup` is not part of the normal local loop: it provisions remote Cloudflare resources and runs migrations, but never seeds data.

## Conventions

- **Contracts first.** API request/response shapes live in `packages/shared` as Zod schemas; both web and worker consume them. Adding or changing an endpoint means updating the schema and the endpoint-map comment first. The Phase-2 upload/serve contracts are locked — additive changes only.
- **Access is the only gate.** Every `/api/*` route runs the Access middleware + member middleware; per-group authorization uses `isMember()` explicitly, and a nonexistent group must answer identically to one you're not in (403 — group existence is not probeable).
- **R2 keys never cross the wire.** Clients see `/api/media/:id/:tier` URLs only; keys live in D1 rows and `apps/worker/src/lib/keys.ts`.
- **One Worker.** The web build is served as static assets by the same Worker that runs the API — never add a second deploy target such as Pages.
- **Explicit cascades, deliberate delete order.** Never rely on D1 foreign-key cascades; delete dependent rows explicitly via `db.batch()`. Single-media delete removes R2 objects first and the row second so a failure remains retryable. Admin user/group cascades snapshot keys, delete D1 rows first to close the member/group gate atomically, then purge R2 best-effort (`lib/r2.ts` chunks the 1000-key delete limit). D1 rows are authoritative; orphaned blobs are preferable to dangling rows in those cascades.
- **No secrets or live operational identifiers in the public repo.** `wrangler.jsonc` upstream is a template with placeholders/empty deployment-specific values. Secrets go through `wrangler secret put` / `.dev.vars` (gitignored); account/database/Access ids may live in your local working copy or private fork but must not be committed upstream.
- **Status honesty.** Do not call the build a complete or tagged v1 while release gates remain open. v1 upload scope is single-PUT files up to 5 GiB; multipart larger-file upload is post-v1 scope.

## Verifying changes

`pnpm typecheck && pnpm lint && pnpm build` — the same three gates CI runs. CI also runs `pnpm audit --prod --audit-level=moderate`, and Dependabot opens weekly dependency-update PRs. The audit threshold is deliberate: moderate and higher production advisories fail CI, while low-severity advisories are reviewed through dependency-update PRs instead of blocking every change. If a moderate advisory cannot be fixed because it is not applicable to this app, document that triage explicitly in the PR before considering any exception.

For API behavior, the local loop above plus `curl` against the stub identity covers most of it; seed extra rows and objects with `wrangler d1 execute cf-mediashare-db --local --command ...` and `wrangler r2 object put <bucket>/<key> --local --file ...`.

## PRs and branches

Phase-scoped and each independently mergeable — main stays deployable at all times. `main` is protected: changes land through PRs, the `verify` CI check must pass, linear history is required, force-pushes/deletions are disabled, and head branches are deleted after merge. See `RELEASING.md` for the full policy and release-tagging rules.

Please do not open public issues or PRs for security vulnerabilities; use the private reporting path in `SECURITY.md` instead.
