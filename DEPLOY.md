# Deploy guide

Clone → working deployment in your own Cloudflare account. This guide reflects the current one-Worker architecture: the same Worker serves the web app, API, media bytes, and access enforcement. There is no Pages project.

## Prerequisites

- A Cloudflare account.
- Node.js 22+ and pnpm 10+. The repo's `.nvmrc` selects Node 22, the minimum supported major.
- Cloudflare authentication available to Wrangler: either run `pnpm exec wrangler login` after install or export `CLOUDFLARE_API_TOKEN`.
- If your credentials can access several accounts, also export `CLOUDFLARE_ACCOUNT_ID` for the target account. Setup refuses to guess.

## Configuration model: template + local overlay

The repository intentionally does **not** contain a ready-to-deploy `wrangler.jsonc`. It commits `wrangler.template.jsonc` with placeholder/empty deployment identifiers. Running setup copies that template to `wrangler.jsonc`, which is gitignored and is your local deployment overlay.

- Edit **`wrangler.jsonc`** for your own Access/account/deployment values.
- Never put those values in **`wrangler.template.jsonc`**; CI checks that it stays depersonalized.
- Secrets still do not belong in either file — use `wrangler secret put` for production and `.dev.vars` locally.

## 1. Provision resources

```bash
pnpm install
pnpm exec wrangler login   # skip when CLOUDFLARE_API_TOKEN is already exported
pnpm run setup
```

This creates the R2 bucket and D1 database, applies the bucket CORS rules needed for direct browser→R2 uploads, writes the fresh D1 `database_id` and your `CF_ACCOUNT_ID` into the generated `wrangler.jsonc`, and runs migrations. It is idempotent — re-run it safely. Setup does **not** seed members or groups; seeding is a separate bootstrap step below.

Useful variations:

```bash
pnpm run setup --local                         # also migrate the local dev D1
pnpm run setup --origin https://example.com    # pin upload CORS instead of '*'
```

Before creating anything, setup validates the overlay against the authenticated account. If `wrangler.jsonc` contains a database or account id that belongs to a different deployment, it fails instead of silently provisioning resources while leaving the config pointed at the foreign deployment. To start fresh, preserve the old overlay and copy the template again:

```bash
mv wrangler.jsonc wrangler.jsonc.backup
cp wrangler.template.jsonc wrangler.jsonc
pnpm run setup
```

## 2. Bootstrap deploy (to establish the Worker URL)

Cloudflare Access needs the application URL, but the workers.dev URL is easiest to copy after the Worker exists. Do one pre-Access deploy:

```bash
pnpm run deploy:bootstrap
```

This runs the same resource/account validation as a normal deploy but explicitly permits blank Access vars. Note the deployed URL (`https://cf-mediashare.<your-subdomain>.workers.dev`, unless you use a custom domain). At this point the Access vars are still empty, so protected API calls intentionally return 401 — configure Access next. Before the outer Access application exists, `curl https://<worker-url>/api/health` should return the public health JSON; after Access is enabled, an unauthenticated curl is expected to stop at the Access challenge instead.

If you already know the final hostname — for example a custom domain, or you know your workers.dev subdomain — you may configure Access first and skip this bootstrap deploy.

## 3. Configure Cloudflare Access

In the [Zero Trust dashboard](https://one.dash.cloudflare.com/):

1. **Access → Applications → Add a self-hosted application** pointing at the Worker URL from step 2 (or your custom domain).
2. Choose a login method:
   - **Email one-time PIN** — no external key needed.
   - **Google / GitHub** — needs your own OAuth app credentials.
3. Add a policy allowing your members' emails.
4. Copy the application's **Audience (AUD) tag** and your **team domain** into the gitignored `wrangler.jsonc`:

```jsonc
"vars": {
  "ACCESS_TEAM_DOMAIN": "your-team.cloudflareaccess.com",
  "ACCESS_AUD": "<64-character-audience-tag>",
  ...
}
```

Leave `ACCESS_APP_ID` and `ACCESS_POLICY_ID` blank unless you need to disambiguate multiple Access allow policies (see §7). The Worker verifies the per-request Access JWT (issuer, audience, expiry) against your team's public keys — this is the only gate. An email that passes Access but isn't in the `users` table still gets a 403.

## 4. Seed your first admin (then manage members in-app)

You only need to seed enough to bootstrap **one admin** — after that, the in-app **Admin** screen handles invites, group assignment, and removals (see §7).

```bash
cp scripts/setup/seed.example.sql scripts/setup/seed.sql
# edit seed.sql: at minimum, one group and yourself with is_admin = 1 (the operator)
pnpm exec wrangler d1 execute cf-mediashare-db --remote --file scripts/setup/seed.sql
```

`scripts/setup/seed.sql` is gitignored because it usually contains real member emails. `scripts/setup/seed.example.sql` is only an example. For local dev, `pnpm seed:local` applies the example file as-is; for production you copy/edit/apply it manually as shown here.

Use lowercase emails in seed SQL; lowercase is the canonical form written by in-app invites. Lookup is case-insensitive, so a legacy manually seeded mixed-case row still matches the Access sign-in email, but canonical lowercase rows avoid case-only duplicates. `is_admin = 1` users can delete/recaption anyone's media **and** reach the Admin screen; everyone else manages only their own uploads.

## 5. R2 credentials for direct uploads

Uploads go **directly from the browser to R2** via presigned URLs when the Worker has an R2 API token to sign them:

1. Dashboard → **R2 → Manage API tokens → Create API token** — permission **Object Read & Write**, scoped to the `cf-mediashare-media` bucket (or your customized bucket name).
2. Store the credentials as Worker secrets:

```bash
pnpm exec wrangler secret put R2_ACCESS_KEY_ID
pnpm exec wrangler secret put R2_SECRET_ACCESS_KEY
```

This step is technically optional: without the secrets, uploads transparently fall back to proxying through the Worker (group-checked either way). Set them so large videos never transit the Worker. v1 accepts files up to the configured 5 GiB single-PUT limit; multipart upload for larger files is post-v1 scope.

## 6. Final deploy and verification

```bash
pnpm run deploy
```

Before building or uploading, this validates that:

- `wrangler.jsonc` exists and is internally consistent — including that no `DEV_STUB_*` local-dev auth bypass vars are present (see "Security model" below).
- the D1 id/name and R2 bucket exist in the active Cloudflare account.
- `CLOUDFLARE_ACCOUNT_ID` (when exported) matches `vars.CF_ACCOUNT_ID`.
- Access team/AUD values are present and well-formed; optional `ACCESS_APP_ID`/`ACCESS_POLICY_ID` pins are valid UUIDs.
- when `CLOUDFLARE_API_TOKEN` is exported with Access permissions, the Access team domain, AUD, app id, and policy id also match live Cloudflare state.

Foreign-looking or mismatched identifiers are errors. Permission/network limitations in optional remote checks are surfaced as warnings rather than silently ignored.

Visit the Worker URL — Access should challenge you, and after signing in you'll land in your gallery. If you can reach the gallery but API calls return 401, recheck `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD`; if they return 403, recheck that your Access email is seeded in D1. For scripted smoke checks after Access exists, use an Access service token or another explicitly bypassed monitoring path; a plain unauthenticated `curl` is expected to be stopped by the outer Access gate.

## 7. Manage members & groups (Admin UI)

Once an admin is signed in, an **Admin** link appears in the top bar (admins only). It manages everything that used to need a seed edit:

- **Invite / remove members**, toggle who's an admin.
- **Create / rename / delete groups.** Deleting a group or a member also deletes the media scoped to them — D1 rows are removed authoritatively and R2 blob cleanup is best-effort (failures are logged rather than leaving dangling rows).
- **Assign members to groups** via a members × groups checkbox matrix.

The app's two membership layers stay distinct: D1 (which the Worker enforces on every request — the authoritative gate) and the **Cloudflare Access allow-list** (the outer gate that decides who can load the app at all). By default the Admin UI edits D1 only and reminds you to keep the Access policy in step by hand.

### Optional: sync invites into Cloudflare Access automatically

Give the Worker a Cloudflare API token and the Admin UI will push invites/removals into your Access policy's allow-list too — one place to invite, and a per-member badge flags anyone whose D1 membership and Access entry have drifted apart.

1. Dashboard → **API tokens → Create token** with permission **Access: Apps and Policies: Edit** (account-scoped).
2. Store it as a Worker secret:

   ```bash
   pnpm exec wrangler secret put CLOUDFLARE_API_TOKEN
   ```

The Worker finds your Access app by matching `ACCESS_AUD` and edits the first `allow` policy (the one this guide creates). If that app has **several** allow policies, pin the target by setting `ACCESS_APP_ID` / `ACCESS_POLICY_ID` in the gitignored `wrangler.jsonc`. Sync only manages **individually-listed** emails — members allowed via a domain or "everyone" rule are left untouched. A sync failure never blocks the membership change (D1 is authoritative); the UI surfaces a warning so you can reconcile in the dashboard.

## Security model

The deployment's posture, layer by layer — what is enforced, where, and what is deliberately left to the operator.

### Authentication and the dev stub

Cloudflare Access is the only outer gate: the Worker verifies the per-request Access JWT (issuer, audience, expiry) against your team's public keys, and D1 membership decides what each identity can do. Local development replaces this with `DEV_STUB_ACCESS` — a full authentication bypass that trusts a header instead. It must never exist in production, and three layers enforce that:

1. **Deploy-time validation (the strong layer).** `pnpm run deploy` and `pnpm run deploy:bootstrap` refuse to deploy when any `DEV_STUB_*` var is present in `wrangler.jsonc`. This is exhaustive for its threat vector because `wrangler deploy` only deploys `vars` from that file — `.dev.vars` is read by `wrangler dev` only and never uploaded.
2. **Runtime fail-closed guard.** If the stub somehow is active (the residual vector: an operator deliberately pushing it via `wrangler secret put DEV_STUB_ACCESS`, which static validation cannot observe), the middleware refuses to authenticate any request whose host is publicly routable. Production traffic always arrives on your workers.dev/custom hostname — Cloudflare's edge only routes requests to the Worker after matching the request authority to your zone, so a forged loopback `Host` header cannot reach it. Loopback and RFC 1918/LAN hosts keep working so `wrangler dev` (including phone testing over LAN) is unaffected. A non-local request in stub mode is a loud 500 (`dev_stub_in_production`), never an auth bypass.
3. **Documentation.** `.dev.vars.example` labels the stub as local-only.

Residual risk, honestly stated: the runtime guard keys on the request host because the Workers runtime offers no deterministic production signal — `wrangler dev` and a production deploy share the same `wrangler.jsonc` vars. An operator who goes out of their way to serve the Worker on a private-IP-shaped host (not possible through Cloudflare's public edge) could defeat it. Treat the stub secret as what it is — a loaded gun — and never create it.

### Media caching and the tier-URL threat model

Tier URLs (`/api/media/:id/:tier`) are unguessable (they carry random UUIDs) but **not secret**: group members legitimately copy them into chats, they sit in browser history, and any member of a group can read every tier URL in it. Authorization is therefore re-evaluated on every single request — nothing about these URLs is a bearer capability outside the group.

All media responses are `Cache-Control: private` (derivatives add `max-age=31536000, immutable`, since keys never change under a media id). The threat model behind `private`:

- **`public` would be a real bypass.** A shared cache (corporate TLS proxy, upstream CDN cache) storing a derivative could serve a copied tier URL to _unauthenticated_ third parties behind the same cache for up to a year — neither Access nor the membership gate would ever see the request. `private` forbids storage by every downstream shared cache, including Cloudflare's own CDN layer, at zero cost: the only cache that matters for playback, the viewer's own browser, may still cache everything.
- **The in-Worker edge cache is authorization-aware, not downstream.** Thumb/display responses are still cached inside the Worker (per datacenter, keyed by bare URL) to save R2 round-trips — but the membership check runs _before_ the cache lookup on every request, so a hit can only ever go to someone independently authorized for that exact object. Revoking membership closes access immediately, cache or no cache. (The stored copy internally carries edge-cache retention directives because the Cache API refuses `private` responses; the client-facing `private` policy is restored on every hit, and downstream caches never see anything else.)
- **Deletion does not scrub caches** — a member's browser or an edge colo may retain bytes of deleted media until they age out. Keys are never reused, so stale entries can only ever be served to a requester who is currently authorized for that very object; deletion is authoritative in D1 and R2, not retroactive on copies viewers already pulled. This is inherent to any cache-friendly design and called out so operators aren't surprised.

### Conditional requests (media serve path)

`GET /api/media/:id/:tier` evaluates preconditions in the Worker per RFC 9110 §13.2.2 rather than delegating to R2: `If-Match`/`If-Unmodified-Since` failures answer **412**, `If-None-Match`/`If-Modified-Since` hits answer **304** (weak comparison for the former, strong for the latter), and `If-Range` is honored — a mismatched validator yields the full 200 representation instead of a 206, which is what resumable-range clients need. Range streaming is unaffected by all of this.

Deliberate simplifications, documented rather than fixed:

- Multi-range requests (`bytes=0-1,5-9`) are passed to R2 as-is; there is no `multipart/byteranges` support. Browsers never send these for media playback.
- `GET /api/media/:id/download` and the zip endpoints ignore conditional/range headers entirely — they are one-shot attachment downloads, not revalidated resources. Resumable-download support is a possible post-v1 improvement.
- `If-Modified-Since` comparisons use the object upload time, which is correct because keys are immutable — content under a key never changes after finalize.

### CSRF / cross-origin posture

Mutating endpoints (`POST/PUT/PATCH/DELETE`) enforce fetch metadata in the Worker:

- `Sec-Fetch-Site` present → must be `same-origin` (or `none`, which only browser UI can produce). `cross-site` **and** `same-site` are rejected — the app is exactly one origin, so nothing legitimate arrives merely same-site.
- Otherwise `Origin` present → its host must equal the request host; the opaque origin `null` is rejected.
- Neither header → allowed. Non-browser clients (curl smoke checks, Access service tokens) send neither, and every browser since ~2020 sends at least one on mutations — CSRF requires a browser, so this fallback does not open a hole.

This does not rely on the SameSite attribute of the `CF_Authorization` cookie, which is operator-configurable per Access application. Defense in depth beyond it: no CORS headers are ever emitted (so cross-origin `fetch` mutations die at the preflight), and "JSON-only" is deliberately _not_ trusted as a CSRF defense — a `text/plain` form post can carry valid JSON, and the API parses bodies regardless of declared Content-Type.

### Headers

- **App shell** (index.html + bundle, served by the static asset server, which never passes through the Worker): `apps/web/public/_headers` sets a CSP (`default-src 'self'`; `media-src 'self' blob:` for playback and poster capture; `connect-src 'self' https://*.r2.cloudflarestorage.com` so direct-to-R2 presigned PUTs work; `object-src 'none'`; `frame-ancestors 'none'`; `base-uri 'none'`; `form-action 'self'`; `style-src` keeps `'unsafe-inline'` for React inline style attributes), plus `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: same-origin`, `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Resource-Policy: same-origin`, and a restrictive `Permissions-Policy`.
- **API and media responses** carry `X-Content-Type-Options: nosniff` and `Cross-Origin-Resource-Policy: same-origin` from Worker middleware. CORP keeps a copied tier URL from being embedded into a foreign page even if the operator's Access cookie configuration would attach credentials to cross-site subresource requests; every legitimate consumer is same-origin.
- **Media responses deliberately carry no CSP.** Browsers render direct navigations to tier URLs in native image/video viewers, and a restrictive CSP there risks breaking playback in some browsers for no real gain: originals can only ever be one of the fixed photo/video MIME types on the upload allowlist (validated server-side — no SVG, nothing HTML-capable), and `nosniff` pins each response to its declared type, so a crafted upload cannot be reinterpreted as active content.
- **JSON API responses** are additionally stamped `Cache-Control: private, no-store` unless a route chose its own policy — membership-personalized data must not linger in any cache.

If you customize the frontend (web workers, blob-URL images, third-party embeds), keep `apps/web/public/_headers` in sync — the comment block in that file lists exactly what each directive is there for.

## Troubleshooting

- **`wrangler.jsonc does not exist`** — run `pnpm run setup` for a deployment, or `pnpm run config:init` for local-only development.
- **multiple Cloudflare accounts** — export `CLOUDFLARE_ACCOUNT_ID=<32-hex-account-id>` so both setup and deploy validation know which account is intended.
- **foreign database/account identifiers** — setup is protecting you from provisioning one account while pointing at another. Keep the foreign overlay as a backup if needed, copy `wrangler.template.jsonc` to `wrangler.jsonc`, and rerun setup.
- **full deploy says Access is incomplete** — either finish step 3, or use `pnpm run deploy:bootstrap` for the single initial deploy that establishes the Worker URL.
- **deploy validation complains about `vars.DEV_STUB_*`** — the dev auth bypass must never be deployed. Remove it from `wrangler.jsonc`; it belongs only in the gitignored `.dev.vars` for local development.
- **API answers 500 `dev_stub_in_production`** — the auth stub is active on an internet-facing deployment and the Worker is failing closed on purpose. Remove the `DEV_STUB_ACCESS`/`DEV_STUB_EMAIL` secret or var from the deployment and redeploy.
- **upgrading a pre-overlay checkout** — preserve your existing `wrangler.jsonc`; it is exactly the file path now used for the gitignored local overlay. If git treats it as a modify/delete conflict while pulling, keep the file in the working tree and remove it from the index (`git rm --cached wrangler.jsonc`) after resolving. Verify the values, then use `node scripts/setup/validate-config.mjs --offline` for static validation.

## Appendix: fully scripted deploys (CI or AI agents)

Every step above is CLI- or API-driven, so the whole deployment can run unattended — in CI, or by handing this guide to a coding agent. The single manual prerequisite is a **bootstrap API token** ([dashboard → API tokens](https://dash.cloudflare.com/profile/api-tokens)) with account permissions: _Workers Scripts: Edit_, _Workers R2 Storage: Edit_, _D1: Edit_, _Access: Apps and Policies: Edit_, _Access: Organizations: Read_ (or _Zero Trust: Read_, for the team-domain lookup), and — only if the R2 credential step should be automated too — _Account API Tokens: Edit_.

```bash
export CLOUDFLARE_API_TOKEN=<bootstrap token>
export CLOUDFLARE_ACCOUNT_ID=<account id>
```

Wrangler reads both [environment variables](https://developers.cloudflare.com/workers/wrangler/system-environment-variables/) automatically — `pnpm run setup`, `pnpm run deploy:bootstrap`, `pnpm run deploy`, `wrangler d1 execute`, and `wrangler secret put` (which accepts the value on stdin) all work without `wrangler login`.

A scripted run follows the same ordering as the manual flow:

1. `pnpm run setup` — create/migrate R2 + D1 and write the fresh ids into the gitignored `wrangler.jsonc`.
2. `pnpm run deploy:bootstrap` — create the Worker URL and smoke-check `/api/health` before the outer Access gate exists.
3. Create the Access app and policy through the API.
4. Seed the first admin.
5. Create/store the R2 upload credentials.
6. Final `pnpm run deploy` and verify the authenticated browser flow (or use an Access service token for automated smoke checks).

**Access via API** — after the bootstrap deploy, create the app with an inline allow-list policy; the response carries the `aud` tag:

```bash
# team domain for ACCESS_TEAM_DOMAIN:
curl -s "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/access/organizations" \
  -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" # → result.auth_domain

# the app; response → result.aud goes into ACCESS_AUD in wrangler.jsonc:
curl -s -X POST "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/access/apps" \
  -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -H "Content-Type: application/json" \
  --data '{
    "type": "self_hosted",
    "name": "cf-mediashare",
    "domain": "<worker-name>.<subdomain>.workers.dev",
    "policies": [{
      "name": "members",
      "decision": "allow",
      "precedence": 1,
      "include": [{ "email": { "email": "alice@example.com" } },
                  { "email": { "email": "bob@example.com" } }]
    }]
  }'
```

**R2 S3 credentials via API** — [R2's S3 credentials are derived from an API token](https://developers.cloudflare.com/r2/api/tokens/): create a bucket-scoped token via `POST /accounts/{account_id}/tokens` (permission group _Workers R2 Storage Bucket Item Write_, scoped to `cf-mediashare-media`); then the S3 **access key id** is the token's `id` and the **secret access key** is the SHA-256 hex of the token's `value`:

```bash
printf '%s' "$TOKEN_ID"                                   | pnpm exec wrangler secret put R2_ACCESS_KEY_ID
printf '%s' "$TOKEN_VALUE" | shasum -a 256 | cut -d' ' -f1 | pnpm exec wrangler secret put R2_SECRET_ACCESS_KEY
```

Finish with `pnpm run deploy` (ships the Access vars) and verify the authenticated browser flow. `/api/health` is public inside the Worker, but once Access protects the hostname, automated checks need an Access service token or an explicit bypass policy.

> Cloudflare's Deploy to Cloudflare button flow is currently **unsupported** for this repository: the supported configuration is generated locally so fresh clones cannot carry another deployment's identifiers. Use the wrangler flow above.

## Costs

Roughly $6.35/month per 100 GB deployment on Workers Paid ($5 Workers + ~$1.35 R2), before any optional post-v1 services. It can run near $1.35/month on Workers Free if the free CPU/request limits fit your usage. See PRD §9.

One CPU-plan note for bulk downloads: server-side ZIP generation CRC32s every streamed byte at roughly 1.5–2 s of CPU per GiB (measured; see `packages/shared/bench/zip-bench.mjs`). On Workers Paid, a max-size ~3.75 GiB archive part costs ~6–8 s CPU against the 30 s default per-request budget (raisable to 5 min via `limits.cpu_ms` — see the commented example in `wrangler.template.jsonc`); memory stays bounded at ~1 MiB per in-flight archive regardless of part size. On Workers Free (10 ms CPU per request) server-side zips scale to a few MiB at most, so GiB-scale bulk downloads effectively require desktop Chromium there: the app zips client-side into a user-picked file wherever the File System Access API exists, while Firefox/Safari/mobile fall back to the worker-side archive URLs.
