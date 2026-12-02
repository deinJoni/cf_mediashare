# CLAUDE.md

Guidance for working in this repo. Product spec: `PRD.md`. Build plan & phases: `DEVELOPMENT.md`. Release/branch governance: `RELEASING.md`. Security reporting: `SECURITY.md`.

## What this is

Self-hosted, Cloudflare-native photo/video sharing for small trusted groups. OSS, clone-and-deploy into your own Cloudflare account. Currently a **working pre-release MVP**: the v1 feature scope is implemented in `main` (uploads up to 5 GiB, gallery/viewing, single + bulk download, captions, delete, metadata, and the admin UI for members/groups + optional Cloudflare Access allow-list sync), but no `v1.0.0` tag exists yet because correctness/security hardening and clean-clone provisioning are release gates. Multipart upload for >5 GiB files is post-v1 scope (Phase 7), not missing v1 functionality.

## Non-obvious conventions

- **One Worker, not two deploys.** `apps/web` builds to static assets served by the _same_ Worker that runs the API (`apps/worker`). `wrangler.template.jsonc` is the committed depersonalized template; `pnpm run setup`/`config:init` generates the gitignored root `wrangler.jsonc` overlay that wrangler actually uses (`apps/worker` passes `--config ../../wrangler.jsonc`). Don't add a second deploy target such as Pages.
- **Contracts first.** Shared domain types + Zod API contracts live in `packages/shared` and are the single seam between web and worker. Define/lock contracts there before implementing either side. Phase 2 _locks_ the upload/serve contracts.
- **Access is the only gate.** All `/api/*` requests and the optional `/mcp` endpoint carry a verified Cloudflare Access JWT (`apps/worker/src/middleware/access.ts`, jose + team JWKS); per-group filtering is enforced explicitly in the Worker (D1 has no row-level security). Local dev uses a stub (`DEV_STUB_ACCESS` in `.dev.vars`); in stub mode an `X-Dev-Stub-Email` request header switches identity per-request for permission testing. The stub is guarded in depth against production use — deploy validation rejects `DEV_STUB_*` vars and the middleware fails closed on non-local hosts (DEPLOY.md → "Security model"); never deliberately enable it in production.
- **Two upload modes, one contract.** `POST /api/uploads/presign` returns direct-to-R2 presigned PUTs when the `R2_ACCESS_KEY_ID`/`R2_SECRET_ACCESS_KEY` secrets + `CF_ACCOUNT_ID` are set; otherwise it falls back to same-origin `/api/upload-proxy/...` URLs through the Worker (always the case in local dev — miniflare R2 has no S3 endpoint). Clients treat the URLs as opaque. v1 is single-PUT only, capped at 5 GiB.
- **R2 keys never cross the wire.** The client only sees `/api/media/:id/:tier` serve URLs; keys live in D1 rows and `apps/worker/src/lib/keys.ts`. MCP clients only see `/api` derivative links plus `cf-mediashare://media/{id}/{tier}` resource URIs whose reads re-run membership authorization before streaming bounded thumb/display derivatives.
- **Deletion ordering is deliberate.** D1 is authoritative: media deletes and admin member/group cascades copy R2 keys into durable `r2_purge_tasks` in the same `db.batch()` transaction that deletes their rows, then purge R2 best-effort. Failed cleanup is retried by the scheduled/admin reconciler instead of leaving dangling rows or silent orphans. Don't rely on D1 FK `ON DELETE CASCADE`.
- **Admin surface: D1 is authoritative, Access sync is best-effort.** `/api/admin/*` is gated by `adminMiddleware` (`is_admin = 1`) on top of the member gate. Inviting/removing also syncs the Cloudflare Access allow-list via the CF API (`lib/access-admin.ts`) **only** when `CLOUDFLARE_API_TOKEN` is set — that sync never throws into a route and never blocks the D1 change; it returns an `accessSync` status the UI surfaces.
- **Every phase ships.** Keep PRs phase-scoped (see `DEVELOPMENT.md`); main stays demoable. `main` is protected and uses PR + CI (`verify`) + linear history; no long-lived feature branches.
- **No secrets or live deployment ids committed.** `wrangler.template.jsonc` must stay depersonalized (CI enforces this); non-secret personalized `vars` belong only in the generated gitignored `wrangler.jsonc` overlay. Secrets go via `wrangler secret put` / `.dev.vars` (gitignored).

## Commands

`pnpm dev` (web watch + wrangler dev) · `pnpm build` · `pnpm typecheck` · `pnpm lint` · `pnpm test` · `pnpm run setup` (provision R2+D1+CORS+migrations; no seeding) · `pnpm run deploy` · `pnpm migrate:local` + `pnpm seed:local` (local D1; seed pairs with `DEV_STUB_EMAIL=alice@example.com`).
