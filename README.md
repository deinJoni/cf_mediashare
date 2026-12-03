# cf-mediashare

Self-hosted, **Cloudflare-native** photo & video sharing for small, trusted groups. Clone it, deploy it into **your own** Cloudflare account, invite your people. No central service, no shared backend.

> Status: **`v1.0.0` released.** The v1 feature scope is implemented and the release gates (correctness/security hardening, clean-clone provisioning validation) are closed: upload photos and videos up to 5 GiB, browse, view, download (single files, selections, whole-group ZIPs), caption, delete, and administer members/groups in-app. Multipart upload for files over 5 GiB is post-v1 scope. See [`DEVELOPMENT.md`](./DEVELOPMENT.md) for status semantics and [`RELEASING.md`](./RELEASING.md) for release governance.

## What you get

- **Private groups** — members only see media in groups they belong to; enforcement lives in the Worker, in front of every byte served.
- **Direct-to-R2 uploads** — the browser generates thumbnails/posters client-side and PUTs straight to R2 via presigned URLs; a 500 MB video never proxies through the Worker when R2 credentials are configured. (Without them, uploads transparently fall back to proxying — handy locally.)
- **Fast gallery** — thumbnail grid with infinite scroll, lightbox at display size, original on demand, video seeking via HTTP range requests, immutable edge caching for derivatives.
- **Bulk downloads** — whole-group archives stream as bounded ZIP parts to the OS download manager; selections and desktop browsers zip client-side into a picked file. Store-mode archives, no decompression CPU.
- **Admin screen** — operators invite/remove members, create groups, and assign people via a members × groups matrix; optionally syncs invites into the Cloudflare Access allow-list (see [`DEPLOY.md`](./DEPLOY.md)).
- **Optional read-only MCP endpoint** — members can connect capable agents to `/mcp` for identity, group, and media-metadata browsing plus bounded thumbnail/display derivatives. It is disabled by default and uses the same Access + D1 membership checks (see [`DEPLOY.md`](./DEPLOY.md)).
- **Zero egress cost** — media lives in R2; roughly $6.35/month for a 100 GB deployment on Workers Paid, or about $1.35/month on the Workers free tier if its limits fit your usage.

## Architecture

A **single Worker** hosts the API, media serving, access enforcement, **and** serves the built web app as static assets — one `wrangler deploy`, one binding set. There is no separate Pages deployment.

| Concern                  | Cloudflare service        |
| ------------------------ | ------------------------- |
| Frontend + API + serving | Workers (+ static assets) |
| Auth gate                | Access (Zero Trust)       |
| Metadata                 | D1                        |
| Blob storage             | R2 (free egress)          |

Per-group access control: Access verifies _who_ you are (JWT on every request, verified in the Worker against your team's public keys); the Worker resolves your groups from D1 and filters every query and every served byte. Media URLs are useless outside the deployment.

## Layout

```
apps/web         React + Vite frontend (built → served as static assets)
apps/worker      Worker: API, media serving, access enforcement (Hono)
packages/shared  Domain types + Zod API contracts (the web↔worker seam)
migrations       D1 schema
scripts/setup    Provisioning helper (R2 + D1 + CORS + migrations)
wrangler.template.jsonc   Committed bindings/vars template (depersonalized)
wrangler.jsonc   Generated local overlay (gitignored; created by setup)
```

## Quick start (local)

Requires Node.js 22+ and pnpm 10+. If you use nvm, `nvm use` selects Node 22, the repo's minimum supported major, from `.nvmrc`.

```bash
pnpm install
cp .dev.vars.example .dev.vars
pnpm config:init      # create the gitignored wrangler.jsonc local overlay
pnpm migrate:local    # create the local D1 schema
pnpm seed:local       # example groups + members (alice@example.com / bob@example.com)
pnpm dev              # web build --watch + wrangler dev (one local origin)
```

`wrangler.template.jsonc` is the committed, depersonalized config. The generated `wrangler.jsonc` is gitignored — that is where setup and you put account-specific ids, so they cannot be committed accidentally.

Local dev uses an Access **stub** (`DEV_STUB_ACCESS`) so you don't need Zero Trust configured — you browse as `DEV_STUB_EMAIL` (default `alice@example.com`, matching the example seed). In stub mode an `X-Dev-Stub-Email` header switches identity per request, which is handy for testing permissions. Uploads go through the Worker into the local R2 simulator automatically.

`pnpm seed:local` is the only seeding step in local dev. `pnpm run setup` provisions remote Cloudflare resources and runs migrations; it never seeds example or production members.

The example `.dev.vars` also enables the optional MCP endpoint locally. After `pnpm dev` is running, point a Streamable HTTP MCP client at `http://localhost:8787/mcp`. Local requests use the Access stub identity rather than OAuth; production clients use Access Managed OAuth as described in [`DEPLOY.md`](./DEPLOY.md).

## Deploy to your account

The full walkthrough with every dashboard click lives in [`DEPLOY.md`](./DEPLOY.md); this is the shape of it.

**Prerequisites:** a Cloudflare account, Node.js 22+, pnpm 10+.

```bash
# 1. Provision — R2 bucket + CORS, D1 + migrations; writes your ids into the
#    gitignored wrangler.jsonc overlay
pnpm install
pnpm exec wrangler login   # or export CLOUDFLARE_API_TOKEN first
pnpm run setup

# 2. Bootstrap deploy (establishes the <name>.<subdomain>.workers.dev URL)
pnpm run deploy:bootstrap
```

Then the one-time configuration steps:

3. **Gate it with Access** — in [Zero Trust](https://one.dash.cloudflare.com/): add a self-hosted application for your Worker URL, pick a login method (email one-time PIN needs no external keys), allow your members' emails. Copy the app's **AUD tag** and your **team domain** into the gitignored `wrangler.jsonc` (`ACCESS_AUD`, `ACCESS_TEAM_DOMAIN`).
4. **R2 credentials for direct uploads** — create an R2 API token (Object Read & Write, scoped to the bucket) and store it: `pnpm exec wrangler secret put R2_ACCESS_KEY_ID` / `pnpm exec wrangler secret put R2_SECRET_ACCESS_KEY`. (Optional — without it, uploads proxy through the Worker.)
5. **Seed your first admin** — edit a copy of `scripts/setup/seed.example.sql`, then `pnpm exec wrangler d1 execute cf-mediashare-db --remote --file <your-seed.sql>`. This is manual; setup never seeds members.

Finish with `pnpm run deploy` to validate the full config and ship the Access values.

Total cost: roughly $6.35/month for 100 GB on Workers Paid, or about $1.35/month on the free tier if its limits fit your usage.

> Your deployment's operational identifiers (database/account/Access ids) live only in the gitignored `wrangler.jsonc` overlay — the repo cannot accidentally carry them. Secrets never belong in either config file: use `wrangler secret put` and `.dev.vars`.

### Deploying with an AI agent

Everything above is CLI- or API-driven, so a coding agent (Claude Code, Cursor, etc.) can run the whole deployment unattended. The only thing you must create by hand is one **bootstrap API token** ([dashboard → API tokens](https://dash.cloudflare.com/profile/api-tokens)) with these account permissions: _Workers Scripts: Edit_, _Workers R2 Storage: Edit_, _D1: Edit_, _Access: Apps and Policies: Edit_, _Access: Organizations: Read_ (or _Zero Trust: Read_) — plus _Account API Tokens: Edit_ if the agent should also mint the R2 upload credentials.

Hand the agent the token and this prompt:

```bash
export CLOUDFLARE_API_TOKEN=<bootstrap token>   # wrangler picks both up automatically —
export CLOUDFLARE_ACCOUNT_ID=<account id>       # no interactive `wrangler login` needed
# "Deploy this repo to my Cloudflare account following DEPLOY.md."
```

What the agent can do non-interactively:

- `pnpm run setup`, `pnpm run deploy:bootstrap`, and later `pnpm run deploy` — wrangler authenticates from the env vars.
- **Access app via API**: `POST /accounts/{account_id}/access/apps` with `type: "self_hosted"`, `domain: "<worker>.workers.dev"`, and an inline policy allowing your member emails; the response carries the **AUD tag**, and `GET /accounts/{account_id}/access/organizations` returns the team domain — both go into the gitignored `wrangler.jsonc`.
- **R2 S3 credentials via API**: create a bucket-scoped token at `POST /accounts/{account_id}/tokens` — the S3 _access key id_ is the token's `id` and the _secret_ is the SHA-256 hex of the token value — then pipe them into `wrangler secret put`.
- Seed members with `wrangler d1 execute … --remote --file seed.sql`, smoke-check `/api/health` before the outer Access gate exists, and verify the final authenticated browser flow after the final deploy.

### Deploy to Cloudflare button

Unsupported. The repository deliberately commits only `wrangler.template.jsonc` and generates the real `wrangler.jsonc` locally, so fresh clones cannot carry another deployment's identifiers. Use the wrangler flow above (or hand [`DEPLOY.md`](./DEPLOY.md) to an agent).

## Project docs

- [`PRD.md`](./PRD.md) — product scope and architecture intent
- [`DEVELOPMENT.md`](./DEVELOPMENT.md) — phase plan, current status, dev conventions
- [`DEPLOY.md`](./DEPLOY.md) — clone-to-production deployment guide
- [`CONTRIBUTING.md`](./CONTRIBUTING.md) — dev loop, PR and branching rules
- [`SECURITY.md`](./SECURITY.md) — vulnerability reporting and operator security expectations
- [`RELEASING.md`](./RELEASING.md) — release numbering, tagging, and repository governance

## Scripts

| Command                                  | Does                                                 |
| ---------------------------------------- | ---------------------------------------------------- |
| `pnpm dev`                               | Local dev (web watch + `wrangler dev`)               |
| `pnpm build`                             | Build all packages                                   |
| `pnpm typecheck`                         | Typecheck all packages                               |
| `pnpm lint`                              | Lint all packages                                    |
| `pnpm format`                            | Prettier write                                       |
| `pnpm config:init`                       | Create the gitignored local `wrangler.jsonc` overlay |
| `pnpm config:sync`                       | Repair overlay drift after upstream `git pull`s      |
| `pnpm validate:config`                   | Static + remote pre-deploy config validation         |
| `pnpm run setup`                         | Provision R2 + CORS + D1 + migrations (no seed)      |
| `pnpm migrate:local` / `pnpm seed:local` | Local D1 schema / example data                       |
| `pnpm migrate:remote`                    | Apply D1 migrations to the remote database           |
| `pnpm test`                              | Script unit tests + workspace test suites            |
| `pnpm run deploy:bootstrap`              | First validated deploy before Access is configured   |
| `pnpm run deploy`                        | Fully validated build + `wrangler deploy`            |
| `pnpm smoke`                             | Post-deploy `/api/health` smoke check                |

## License

[MIT](./LICENSE)
