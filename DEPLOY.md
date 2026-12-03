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

Because the overlay is gitignored, `git pull` updates the template but never your overlay. When upstream adds routes, cron triggers, or vars, `pnpm validate:config` warns that the overlay has drifted. Repair it with:

```bash
pnpm config:sync           # or --dry-run to preview
```

Sync rebuilds `wrangler.jsonc` from the current template — picking up every upstream structural change and comment — while carrying your deployment forward:

- provisioning/identity values: database id and name, account id, bucket name, worker name, Access values;
- all vars whose keys the template still knows (including your tuned `MAX_UPLOAD_BYTES`, `MCP_ENABLED`, …);
- documented structural customizations: a custom reconcile cadence in `triggers.crons`, an uncommented `limits.cpu_ms`, and custom-domain routing (`routes`/`route`/`workers_dev`).

A timestamped backup (`wrangler.jsonc.backup-*`, also gitignored) is written first. Overlay vars or top-level keys the template does not know are dropped and **listed in the output**; they are almost always dead config from an older template generation, but re-apply deliberate fork customizations from the backup afterwards.

## 1. Provision resources

```bash
pnpm install
pnpm exec wrangler login   # skip when CLOUDFLARE_API_TOKEN is already exported
pnpm run setup
```

This creates the R2 bucket and D1 database, applies the bucket CORS rules needed for direct browser→R2 uploads, writes the fresh D1 `database_id` and your `CF_ACCOUNT_ID` into the generated `wrangler.jsonc`, and runs migrations. It is idempotent — re-run it safely: existing resources are skipped, and existing CORS rules are preserved unless you pass `--origin` explicitly (so a pinned origin is never silently widened back to `*` on a plain re-run). Setup does **not** seed members or groups; seeding is a separate bootstrap step below.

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

This runs the same resource/account validation as a normal deploy but explicitly permits blank Access vars. Note the deployed URL (`https://cf-mediashare.<your-subdomain>.workers.dev`, unless you use a custom domain). At this point the Access vars are still empty, so protected API calls intentionally return 401 — configure Access next. `curl https://<worker-url>/api/health` should return the public health JSON. The Worker intentionally keeps that probe outside its own member gate before and after Access setup; whether the outer Access layer also intercepts it depends on how your Access application/policies are scoped (see the operations smoke-check section).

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

### Optional: expose the MCP endpoint to members' agents

The Worker includes a stateless Streamable HTTP MCP server at `/mcp`, disabled unless you opt in. The initial surface is deliberately read-only: `mediashare_whoami`, `mediashare_list_groups`, `mediashare_list_media`, and `mediashare_get_media`, plus `cf-mediashare://media/{mediaId}/{tier}` resources for the bounded JPEG `thumb`/`display` derivatives. It does **not** expose originals, archives, upload/delete/caption tools, admin tools, service-account identities, or R2 keys.

1. In the gitignored `wrangler.jsonc`, set `"MCP_ENABLED": "true"`; optionally adjust `"MCP_MAX_RESOURCE_BYTES"` (default `8388608`). Redeploy with `pnpm run deploy`.
2. In Zero Trust → **Access → Applications**, edit the same self-hosted application that protects the Worker and enable **Managed OAuth** in advanced settings. This is the supported configuration because the Worker validates the normal `Cf-Access-Jwt-Assertion`; do not put a second OAuth authorization server in front of `/mcp`.
3. Enable/configure OAuth client registration for the MCP clients you use. Dynamic Client Registration usually needs explicit redirect URIs for hosted clients; local CLI clients generally need localhost/loopback redirects allowed. When the dashboard does not expose a needed field, update the application through the Access API's `oauth_configuration`, preserving the rest of the app object:

   ```jsonc
   {
     "oauth_configuration": {
       "enabled": true,
       "dynamic_client_registration": {
         "enabled": true,
         "allow_any_on_localhost": true,
         "allow_any_on_loopback": true,
         "allowed_uris": [
           "https://claude.ai/api/mcp/auth_callback",
           "https://claude.com/api/mcp/auth_callback",
         ],
       },
       "grant": { "access_token_lifetime": "15m", "session_duration": "720h" },
     },
   }
   ```

   Adjust redirect URIs and session lifetimes for your clients and risk tolerance.

4. In the member's MCP client, add server URL `https://<your-worker-host>/mcp`. A compliant client receives Access' OAuth challenge, sends the member through the normal Access login/policy evaluation, and then calls the endpoint; the Worker still receives and verifies the normal Access JWT.
5. Keep the Access policy aligned with D1 membership. Access decides who can authenticate; D1 decides whether they are a member and which groups/media each MCP operation can see.

Operational warnings:

- An agent acts **as the authenticated member**. Captions, file names, and other media metadata are untrusted user-controlled content and can contain prompt-injection text. The MCP instructions tell clients this, but instructions are not a security boundary.
- The MCP surface is read-only as a safety shaping measure, not a sandbox: a malicious or compromised agent with a member's valid Access credential could still call the ordinary REST API. Only enable MCP for members/clients you already trust with membership access.
- Access service tokens are intentionally not a supported MCP identity in this initial implementation. They do not carry the member email identity this deployment uses for authorization.
- MCP derivative reads are buffered and base64-encoded through the Worker. They do not incur R2 egress charges, but they do consume Worker requests/CPU and response bandwidth; keep the resource-byte cap conservative.
- MCP responses are explicitly `private, no-store`. Do not add a cache rule for `/mcp`.
- Browser-hosted MCP clients are out of scope by design: the fetch-metadata CSRF layer rejects cross-site browser POSTs, and the handler's Origin allowlist covers only localhost-class development origins. Use non-browser agents, CLIs, or server-side MCP connectors.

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

- `wrangler.jsonc` exists and is internally consistent — including that no `DEV_STUB_*` local-dev auth bypass vars are present (see "Security model" below), no real secrets (`CLOUDFLARE_API_TOKEN`, the R2 credential pair) sit in plaintext `vars`, and the `/api/*` worker-first routing invariant is intact.
- the D1 id/name and R2 bucket exist in the active Cloudflare account, and the database has no unapplied migrations (the documented order is migrate → deploy).
- `CLOUDFLARE_ACCOUNT_ID` (when exported) matches `vars.CF_ACCOUNT_ID`, the deprecated `CF_ACCOUNT_ID` environment variable is not steering wrangler invisibly, and no conflicting top-level `account_id` exists in the config.
- Access team/AUD values are present and well-formed; optional `ACCESS_APP_ID`/`ACCESS_POLICY_ID` pins are valid UUIDs.
- when `CLOUDFLARE_API_TOKEN` is exported with Access permissions, the Access team domain, AUD, app id, and policy id also match live Cloudflare state.
- the overlay has not drifted from the template's operational structure (a warning repaired with `pnpm config:sync`).

Foreign-looking or mismatched identifiers are errors. Permission/network limitations in optional remote checks are surfaced as warnings rather than silently ignored.

Visit the Worker URL — Access should challenge you, and after signing in you'll land in your gallery. If you can reach the gallery but API calls return 401, recheck `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD`; if they return 403, recheck that your Access email is seeded in D1. Then run the scripted smoke check in the operations section against `/api/health`; if your outer Access policy intercepts that deliberately public probe, use an Access service token or a narrowly scoped health-path bypass.

## 7. Manage members & groups (Admin UI)

Once an admin is signed in, an **Admin** link appears in the top bar (admins only). It manages everything that used to need a seed edit:

- **Invite / remove members**, toggle who's an admin.
- **Create / rename / delete groups.** Deleting a group or a member also deletes the media scoped to them — D1 rows are removed authoritatively and their R2 keys are durably queued for best-effort cleanup.
- **Assign members to groups** via a members × groups checkbox matrix.

The app's two membership layers stay distinct: D1 (which the Worker enforces on every request — the authoritative gate) and the **Cloudflare Access allow-list** (the outer gate that decides who can load the app at all). By default the Admin UI edits D1 only and reminds you to keep the Access policy in step by hand.

## Storage reconciliation and deletion ordering

The Worker runs a daily storage reconciliation pass (`17 3 * * *` in the committed template). An admin can run the same pass immediately from **Admin → Storage maintenance → Run storage cleanup**, or with:

```bash
curl -X POST https://<worker-url>/api/admin/reconcile
```

(Through Cloudflare Access, browser/session authentication or a service token is required just like any other API call.)

The pass does four kinds of work:

1. expires pending upload sessions after 24 hours and queues any partial original/display/thumb objects for deletion;
2. scans the R2 bucket for objects that have no `media`, `upload_sessions`, or `r2_purge_tasks` reference and queues those orphans — except the self-managed `_archive-plans/` prefix (see below), which is never treated as orphaned;
3. reclaims expired archive-plan metadata objects (expiry is encoded in their keys);
4. retries the durable purge queue and reports how many tasks were purged, failed, or remain queued.

### Archive plans: snapshot-stable whole-group downloads

Whole-group downloads are planned before they start: the Worker snapshots the ordered media-id list into a small immutable JSON object under `_archive-plans/` in the media bucket and hands out an opaque, creator-bound plan token. Operators should know the visible consequences:

- Parts of one plan are a **stable snapshot** — concurrent uploads cannot shift part boundaries mid-download, and items deleted after planning are skipped in place rather than silently replaced.
- Plans **expire after 24 hours**. A part URL from an expired plan answers `410 archive_plan_expired`; the member simply starts the download again to get a fresh plan. Expiry is enforced on read, so correctness never depends on cleanup timing.
- Plan objects are tiny metadata and self-managed: the reconcile pass reclaims expired ones, and they are explicitly excluded from the orphan sweep so an in-progress multi-part download is never cut off early.

Deletion is consistently **D1-authoritative with durable follow-up cleanup**. Media rows, pending-upload rows, and admin cascades are removed in D1 transactions that also copy their object keys into `r2_purge_tasks`; R2 deletion is then best-effort and retryable. This avoids dangling member-visible rows if R2 is unavailable, while failed cleanup remains observable in the reconcile report (`purgeTasksRemaining` / `purgeTasksFailed`) and in the task rows' `last_error` instead of silently accumulating forever.

Operational caveats:

- Use a **dedicated R2 bucket** for this app. The orphan sweep intentionally deletes objects with no D1 reference; unrelated objects placed in the same bucket are treated as orphans.
- The orphan sweep is a whole-bucket `list()` on every run, so its cost and runtime scale with object count. That tradeoff is appropriate for the small trusted-group deployments this project targets. If a bucket grows very large, reduce the cron cadence in your gitignored `wrangler.jsonc` rather than disabling reconciliation entirely.
- Each run bounds its D1 work, so a large backlog may take several daily/manual passes to drain.
- Existing deployments upgrading to this version must apply the additive D1 migration (`pnpm migrate:remote`) and run `pnpm config:sync`, which rebuilds the gitignored `wrangler.jsonc` from the current template — picking up the `triggers.crons` block and any other upstream structure — while preserving deployment values. Setup only creates that overlay on first use and never rewrites it in place; sync is the supported repair/upgrade path.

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

## Operations: deployment version + smoke verification

`pnpm dev`, `pnpm build`, and `pnpm run deploy` stamp the Worker bundle at build time through Wrangler's esbuild `--define` support. The stamp is:

```text
<root package.json version>+<short git sha>
```

For example, `0.0.0+94b891a`. If the checkout has uncommitted or untracked changes in the git worktree, the stamp becomes `0.0.0+94b891a.dirty` so a production instance cannot masquerade as a clean commit. Outside a git checkout the commit degrades to `unknown`; if Wrangler is invoked without the repository's npm scripts, the endpoint degrades to `dev`/`unknown` rather than failing. Use the package scripts for deploys — a hand-run `wrangler deploy` bypasses the stamping wrapper.

Package-script deploys also attach the same commit/stamp as the Wrangler version message. That makes `pnpm exec wrangler versions list --config wrangler.jsonc` operationally useful when choosing a rollback target instead of forcing you to infer commits from deploy timestamps.

`GET /api/health` is deliberately public inside the Worker and now returns the stamp:

```json
{
  "ok": true,
  "service": "cf-mediashare",
  "version": "0.0.0+94b891a",
  "commit": "94b891ae7e73b75f7e3d7f9ed1189e3f0f62f167"
}
```

This is an intentional, narrow disclosure: it contains no member, group, media, account, secret, or binding data — only which build is answering. It is outside the member gate so uptime and rollback checks do not depend on a login session. Depending on how the outer Cloudflare Access application/policies are scoped, Access may still challenge the path before the Worker sees it; see the service-token option below.

After a deploy, run the repeatable smoke check against the real origin:

```bash
CF_MEDIASHARE_SMOKE_URL="https://cf-mediashare.<your-subdomain>.workers.dev" pnpm smoke
# or, for a custom domain:
pnpm smoke -- --url "https://photos.example.com"
```

The script checks HTTP 200, a JSON content type, the health contract, and non-empty `version`/`commit` fields. It treats the unstamped `dev`/`unknown` fallbacks as failures because they do not identify which build is serving; deploy from a git checkout through the package scripts when you need production verification. It does **not** follow redirects. You can additionally pin the expected build printed by the deploy wrapper:

```bash
pnpm smoke -- --url "https://photos.example.com" --expect-version "0.0.0+94b891a"
```

If neither an argument nor `CF_MEDIASHARE_SMOKE_URL`/`SMOKE_BASE_URL` is set, the script falls back to `https://<worker-name>.workers.dev` using the Worker name from `wrangler.jsonc`. That fallback is only a guess because real workers.dev URLs are normally `https://<worker-name>.<account-subdomain>.workers.dev`, and the account subdomain is not stored in Wrangler configuration. Prefer an explicit URL for repeatable operations.

If your Access configuration intercepts `/api/health`, the script can send an Access service token without printing it:

```bash
export CF_ACCESS_CLIENT_ID="<service-token-client-id>"
export CF_ACCESS_CLIENT_SECRET="<service-token-client-secret>"
pnpm smoke -- --url "https://photos.example.com"
```

The smoke check proves reachability, worker liveness, JSON shape, and which build is deployed. It intentionally does **not** prove that Access login, D1 membership, uploads, media serving, or R2 writes work. Verify those authenticated flows manually in a browser after meaningful deploys: sign in, load the gallery, upload a small file, open it, and download it.

## Operations: remote migration ordering

The initial `pnpm run setup` already provisions D1 and applies the initial migration before the first deploy. For later schema changes, treat the database as shared state that is **not** versioned or rolled back with the Worker.

Use expand-contract migrations:

1. **Expand** — add tables, columns, or indexes in a backward-compatible way (new columns nullable or with safe defaults; no drops/renames).
2. Apply the expansion remotely.
3. Deploy code that can work with both the old and new shape.
4. Smoke-check and keep the release long enough that you no longer expect to roll back across the change.
5. **Contract** in a later release — remove old columns/tables or tighten constraints only after old code is gone.

For a backward-compatible expansion, prefer migrating **before** deploying the code that needs it:

```bash
# Optional: inspect which migration files Wrangler has not applied yet.
pnpm exec wrangler d1 migrations list cf-mediashare-db --remote --config wrangler.jsonc

# Apply them. Equivalent to the package script `pnpm migrate:remote`.
pnpm exec wrangler d1 migrations apply cf-mediashare-db --remote --config wrangler.jsonc

pnpm run deploy
CF_MEDIASHARE_SMOKE_URL="https://<your-worker-url>" pnpm smoke
```

Migrating first means the new Worker never starts against a schema it requires but does not yet have. The old Worker keeps working during the gap only because the migration is additive/backward-compatible — that compatibility is the operator's responsibility, not something Wrangler proves.

For destructive or shape-changing migrations (drop/rename columns, change meanings, make columns non-nullable without a backfill), do **not** migrate first and do not treat rollback as safe. Split the change into expand + contract releases as above. If the application truly cannot preserve backward compatibility, stop here and redesign the migration before applying it to the only production database.

Before any non-trivial migration, record recovery options:

```bash
# Logical SQL export (schema + rows; metadata only, not R2 bytes):
mkdir -p backups
pnpm exec wrangler d1 export cf-mediashare-db --remote \
  --output "backups/cf-mediashare-db-$(date -u +%Y%m%dT%H%M%SZ).sql" \
  --config wrangler.jsonc --skip-confirmation

# D1 Time Travel metadata / bookmark lookup:
pnpm exec wrangler d1 time-travel info cf-mediashare-db --config wrangler.jsonc --json
```

D1 migrations are forward-only. If a deploy fails after a migration has already run, rolling back the Worker does not un-apply the migration. Choose the next step based on schema compatibility: roll back code only when the old code still understands the migrated schema; otherwise fix forward or restore D1 deliberately (below).

## Operations: rollback

Cloudflare Worker versions capture the Worker's code, static assets, bindings, and compatibility/configuration state at a point in time. A rollback creates a new deployment that sends 100% of traffic to a selected prior version. It does not create a time machine for account state.

List recent versions/deployments and roll back explicitly:

```bash
pnpm exec wrangler versions list --config wrangler.jsonc
pnpm exec wrangler deployments list --config wrangler.jsonc

# Prefer an explicit version id over relying on the default "previous stable" selection.
pnpm exec wrangler rollback <VERSION_ID> --config wrangler.jsonc

# Verify what is now serving:
CF_MEDIASHARE_SMOKE_URL="https://<your-worker-url>" pnpm smoke
```

Rollback is appropriate when the regression is in Worker code or bundled frontend assets **and** the current D1 schema is still compatible with that older code. It is not a safe first response when a destructive migration, data correction, member/group deletion, or media deletion has already happened.

Rollback does **not** revert:

- D1 migrations or table contents.
- R2 objects — neither accidental deletions nor newly uploaded media.
- Cloudflare Access applications, policies, service tokens, or membership state.
- DNS zone settings or records. (The selected Worker version's routes/custom-domain attachments are redeployed with it, but DNS itself is separate state.)
- Your local `wrangler.jsonc`, local dev database, or git checkout.
- Secrets as an operational rotation mechanism. Secret changes are versioned. If rollback crosses a secret change, Wrangler can hit API error 10220, list the changed secrets, and ask before retrying with force; confirming reverses **all** secret values changed since the target version, not a selective subset. Read that list carefully and never auto-confirm it blindly — rollback is not a substitute for deliberately rotating and verifying credentials.

Other cautions:

- Rollback is limited to the Worker's 100 most recent versions; outside that set, versions expire after 30 days unless currently deployed. Rollback history is not a backup strategy.
- Rollback propagation is fast but not instantaneous. A browser page loaded just before rollback can reference newer hashed static assets; hard-refresh and re-run the smoke check before declaring success.
- If the older version expects schema shape that a migration removed, rollback can make the outage worse. In that situation restore/fix the data model or roll forward with a patch instead.

## Operations: backup, restore, and retention

A small self-hosted deployment has two separate kinds of state with very different recovery properties:

- **D1 metadata** — users, groups, memberships, captions, media rows, and the object keys that make R2 bytes meaningful.
- **R2 media bytes** — originals plus the `display`/`thumb` derivatives. Losing these is losing the photos/videos themselves.

[R2's eleven-nines durability](https://developers.cloudflare.com/r2/reference/durability/) means Cloudflare engineering protects objects against storage failure. It is **not** backup: it does not protect against accidental deletion, a bad application operation, or an attacker/operator using valid credentials. D1 Time Travel is excellent for recent mistakes inside the same Cloudflare account, but it also is not an off-account disaster recovery copy.

### D1 metadata

For production-storage D1 databases, [Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/) is always on and can restore to a minute within the retention window: currently 7 days on Workers Free or 30 days on Workers Paid. Check the database/storage information and available bookmark, then restore deliberately:

```bash
pnpm exec wrangler d1 info cf-mediashare-db --config wrangler.jsonc

# Inspect the bookmark for a point in time:
pnpm exec wrangler d1 time-travel info cf-mediashare-db \
  --timestamp "2026-01-15T12:00:00Z" --config wrangler.jsonc

# Restore in place to a timestamp (or pass --bookmark <bookmark> instead):
pnpm exec wrangler d1 time-travel restore cf-mediashare-db \
  --timestamp "2026-01-15T12:00:00Z" --config wrangler.jsonc
```

Time Travel is the preferred recovery for a bad migration or accidental `UPDATE`/`DELETE` inside its retention window. It is in-place production surgery: export the current database first if there is any chance you will need the newer state.

For an off-account/logical copy, use `d1 export` as shown in the migration section. The export contains schema + rows but **not** media bytes. A running export can block other database requests, so schedule it for a quiet time (usually trivial for a family-sized table). Treat the SQL file as sensitive: it contains member emails, group names, captions, and media metadata. The documented `backups/` directory is gitignored so a dump is not accidentally committed.

Restoring a SQL export is not an idempotent merge — `d1 execute` runs the SQL into whatever database you target. Import it only into an empty/fresh database, or first deliberately clear/recreate the target. A conservative disaster-recovery flow is: create a fresh D1 database, import the export there, verify it, update the gitignored `wrangler.jsonc` database name/id, redeploy, smoke-check, and only then decommission the broken database. Do not run a full dump into a live non-empty database and expect duplicate keys or stale rows to resolve themselves.

### R2 media bytes

R2 currently has no native object versioning or cross-bucket replication feature that makes deleted media recoverable (both are absent from its [S3 API compatibility surface](https://developers.cloudflare.com/r2/api/s3/api/)). The practical options are:

1. **Accept the risk** — reasonable only if originals still exist on family devices or the library is genuinely replaceable. Without an external copy, accidental deletion or account compromise can permanently lose media.
2. **Sync to storage you control** — a NAS, another cloud provider, or a second object-storage account using `rclone` or another S3-compatible tool. This is the recommended answer for irreplaceable family media.
3. **Sync to a separate backup bucket/account** — better than nothing, but still consider credential/account blast radius. Do not confuse "another bucket in the same account" with off-account disaster recovery.

An rclone pattern (remote names are examples) looks like:

```bash
# One-time: configure `r2` with an Object Read token for the media bucket and
# `backup` with credentials for your independent backup destination.
rclone sync r2:cf-mediashare-media backup:cf-mediashare-media \
  --backup-dir "backup:cf-mediashare-media-deleted/$(date -u +%Y%m%d)" \
  --fast-list
```

The `--backup-dir` matters: plain `sync` deletes destination objects that disappeared from R2, which would faithfully replicate an accidental deletion into the backup. Keep deleted/overwritten objects for a retention window, then prune old backup generations according to your storage budget. R2 egress is free, but R2 list/read operation counts and destination storage/API operations still cost money or disk.

Do **not** put expiry lifecycle rules or bucket locks on the primary media bucket as a substitute for backups. Lifecycle expiry would delete family media, and bucket locks prevent the app's intended delete flow. Lifecycle/lock rules can be appropriate on a separate backup bucket.

Restore media by copying objects back to the **exact same keys** (`group-id/media-id/...`) that D1 rows reference. Back up the whole bucket, including derivatives; the app currently has no rebuild-derivatives repair command. Because D1 and R2 age independently, choose backup/restore points as close together as possible. A newer D1 can reference media missing from an older R2 copy; an older D1 can omit media present in a newer R2 copy (orphaned but harmless).

### Retention and recovery expectations

A pragmatic family-deployment baseline:

- Nightly or weekly `rclone sync` of the whole media bucket with deleted-object retention for 30–90 days (or longer if storage is cheap).
- Daily/weekly D1 SQL export retained for 30–90 days, plus reliance on Time Travel for fast recent mistakes.
- A success ping to a dead-man monitor such as healthchecks.io after the backup job, so "backup silently stopped running" alerts someone.
- A small restore drill at least quarterly: inspect a D1 export, copy one media object back, and confirm you know where credentials/config live.

Honest RPO/RTO: with nightly external sync, expect to lose up to a day of new media/metadata in a disaster and to spend hours (not minutes) reconstructing D1/R2 consistently. Without external copies, Cloudflare durability still protects against infrastructure loss but accidental deletion/account compromise may be unrecoverable. Worker secrets are not exportable; keep rotation/recovery instructions in your password manager rather than backing up secret values in plaintext.

## Operations: uptime monitoring

Use an external HTTP monitor against the public health endpoint, not `/`:

```text
GET https://<your-worker-or-custom-domain>/api/health
expect: HTTP 200 and the JSON text "service":"cf-mediashare"
```

A 1–5 minute interval is ample for a small family deployment. `/` is a poor monitor target because an unauthenticated Access redirect/login page does not distinguish a healthy Worker from a broken one.

Low-cost options:

- **Uptime Kuma** — free/open-source and simple if you already have an always-on NAS, home server, or VPS. Use an HTTP(s) or JSON/keyword monitor and your normal notification channel. Remember that monitoring from your own network can miss external DNS/network failures.
- **A hosted uptime service's free tier** — UptimeRobot, Better Stack, or similar. Prefer this when you do not already run Uptime Kuma; external failure domains are useful even if the service is less customizable.
- **Cloudflare Health Checks** — polished and integrated, but standalone checks are not available on the Free plan and they share Cloudflare as a failure domain. Use them as a complement if already paying for a plan that includes them, not as the only monitor.
- **healthchecks.io** — excellent free dead-man monitoring for the backup job described above, but it is not a website uptime poller; do not use it as the `/api/health` monitor itself.

If Access challenges `/api/health` in your deployment, keep the existing application rooted at the site and add a second self-hosted Access application scoped only to `<host>/api/health`. Give that narrow application either a **Service Auth** policy including one dedicated [service token](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/) (then configure the monitor or `pnpm smoke` with its client id/secret headers) or a **Bypass** policy including **Everyone** if public health is acceptable. Access gives the [more specific application path](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/app-paths/) precedence. Test both an unauthenticated `/api/health` request and a still-protected `/api/me` request after changing it. Never bypass all `/api/*`, and do not add the monitoring token to the site-wide application unless you intentionally want it to reach the whole API.

## Operations: direct-upload credential requirements

Direct browser→R2 upload requires **all three** pieces:

- `R2_ACCESS_KEY_ID` (Worker secret)
- `R2_SECRET_ACCESS_KEY` (Worker secret)
- `CF_ACCOUNT_ID` (non-secret `vars` entry, normally written by `pnpm run setup`)

`R2_BUCKET_NAME` is also used to construct the endpoint and must match the bound bucket; deploy validation already catches that mismatch. If any one of the first three is absent, presigning is impossible and `POST /api/uploads/presign` silently returns same-origin `/api/upload-proxy/...` targets instead. Nothing crashes, no data model changes, and the same group authorization is enforced — but the practical upload ceiling and reliability change substantially.

In proxy mode:

- Every byte of the original transits the Worker before being written to R2. The display/thumb derivatives also use the same path, though they are normally small.
- Cloudflare's incoming request-body cap is enforced before application code and depends on the [plan for the hostname](https://developers.cloudflare.com/workers/platform/limits/#request-and-response-limits): currently 100 MB on Free/Pro, 200 MB on Business, and up to 5 GB only on Enterprise-configured zones. `workers.dev` is treated as a Free website, so expect the 100 MB ceiling there even on a Workers Paid account. Large videos can therefore fail with an edge `413` even though `MAX_UPLOAD_BYTES` is 5 GiB.
- The upload is a single non-resumable PUT in v1. A network interruption means restarting the whole object; multipart/resumable upload is post-v1 scope.
- The extra network hop makes throughput dependent on the browser→Worker and Worker→R2 path rather than the browser talking directly to R2's high-bandwidth S3 endpoint. There is no honest fixed slowdown number — but big videos are exactly the case the direct path exists for.

With the secrets configured, the browser PUTs directly to `https://<account-id>.r2.cloudflarestorage.com/...` using a short-lived presigned URL. The Worker only allocates keys/signs and later verifies/finalizes metadata, so the app's documented 5 GiB single-PUT cap is the meaningful R2 limit rather than the lower inbound Worker request cap.

Local development always uses proxy mode because miniflare exposes no real R2 S3 endpoint. For production family libraries with videos, configure the R2 token as described in §5 rather than treating proxy mode as an equivalent long-term configuration.

## Troubleshooting

- **`wrangler.jsonc does not exist`** — run `pnpm run setup` for a deployment, or `pnpm run config:init` for local-only development.
- **multiple Cloudflare accounts** — export `CLOUDFLARE_ACCOUNT_ID=<32-hex-account-id>` so both setup and deploy validation know which account is intended.
- **foreign database/account identifiers** — setup is protecting you from provisioning one account while pointing at another. Keep the foreign overlay as a backup if needed, copy `wrangler.template.jsonc` to `wrangler.jsonc`, and rerun setup.
- **full deploy says Access is incomplete** — either finish step 3, or use `pnpm run deploy:bootstrap` for the single initial deploy that establishes the Worker URL.
- **deploy validation complains about `vars.DEV_STUB_*`** — the dev auth bypass must never be deployed. Remove it from `wrangler.jsonc`; it belongs only in the gitignored `.dev.vars` for local development.
- **API answers 500 `dev_stub_in_production`** — the auth stub is active on an internet-facing deployment and the Worker is failing closed on purpose. Remove the `DEV_STUB_ACCESS`/`DEV_STUB_EMAIL` secret or var from the deployment and redeploy.
- **deploy validation rejects a secret in `vars`** — `CLOUDFLARE_API_TOKEN`, `R2_ACCESS_KEY_ID`, and `R2_SECRET_ACCESS_KEY` are secrets; wrangler vars are plaintext and visible in the dashboard/API. Remove the key from `wrangler.jsonc` and use `pnpm exec wrangler secret put <KEY>` instead.
- **deploy validation reports unapplied migrations** — the database schema is behind the code. Follow the documented order: `pnpm migrate:remote`, then deploy.
- **deploy validation rejects the deprecated `CF_ACCOUNT_ID` environment variable** — wrangler honors it as a hidden account-selection input that can steer deploys to the wrong account. Unset it and export `CLOUDFLARE_ACCOUNT_ID` instead.
- **deploy validation warns that `wrangler.jsonc` has drifted from the template** — a `git pull` brought upstream template changes (routes, crons, vars) that your gitignored overlay predates. Run `pnpm config:sync` (preview with `--dry-run`); it preserves your deployment values and writes a timestamped backup first.
- **upgrading a pre-overlay checkout** — preserve your existing `wrangler.jsonc`; it is exactly the file path now used for the gitignored local overlay. If git treats it as a modify/delete conflict while pulling, keep the file in the working tree and remove it from the index (`git rm --cached wrangler.jsonc`) after resolving. Verify the values, run `pnpm config:sync` to pick up any template structure added since, then use `node scripts/setup/validate-config.mjs --offline` for static validation.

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

Finish with `pnpm run deploy` (ships the Access vars), run `pnpm smoke` against the real URL, and verify the authenticated browser flow. `/api/health` is intentionally public inside the Worker; if your outer Access policy intercepts it, automated checks need an Access service token or a narrowly scoped health-path bypass.

> Cloudflare's Deploy to Cloudflare button flow is currently **unsupported** for this repository: the supported configuration is generated locally so fresh clones cannot carry another deployment's identifiers. Use the wrangler flow above.

## Costs

Roughly $6.35/month per 100 GB deployment on Workers Paid ($5 Workers + ~$1.35 R2), before any optional post-v1 services. It can run near $1.35/month on Workers Free if the free CPU/request limits fit your usage. See PRD §9.

One CPU-plan note for bulk downloads: server-side ZIP generation CRC32s every streamed byte at roughly 1.5–2 s of CPU per GiB (measured; see `packages/shared/bench/zip-bench.mjs`). On Workers Paid, a max-size ~3.75 GiB archive part costs ~6–8 s CPU against the 30 s default per-request budget (raisable to 5 min via `limits.cpu_ms` — see the commented example in `wrangler.template.jsonc`); memory stays bounded at ~1 MiB per in-flight archive regardless of part size. On Workers Free (10 ms CPU per request) server-side zips scale to a few MiB at most, so GiB-scale bulk downloads effectively require desktop Chromium there: the app zips client-side into a user-picked file wherever the File System Access API exists, while Firefox/Safari/mobile fall back to the worker-side archive URLs.
