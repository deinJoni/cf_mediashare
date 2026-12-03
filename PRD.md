# PRD — cf-mediashare: Self-Hosted Photo & Video Sharing (OSS, Cloudflare-native)

_Project: `cf-mediashare`. Status: living product spec — v1 scope is implemented and released as `v1.0.0`. Target platform: Cloudflare. Last updated: December 2026._

---

## 1. Overview

An open-source, self-deployable photo and video sharing app for small, trusted groups. Anyone can clone the repo and deploy it into **their own Cloudflare account** — no central service, no shared backend, no vendor lock-in beyond Cloudflare itself. Each deployment is fully owned by the person who runs it; they bring their own account and credentials ("bring your own key").

The reference use case is a single all-Cloudflare deployment serving ~10 known users across a few groups and ~100 GB of media. The repository is a clean OSS template rather than one operator's personalized deployment.

This is **not** a hosted SaaS. There is no multi-tenant operator; every user is also their own operator.

### Current status and scope semantics

- **v1 feature scope:** F1–F8 below, with single-PUT photo/video uploads up to the enforced 5 GiB limit and the in-app admin screen, plus the optional read-only MCP endpoint for agent access (disabled by default; see §5).
- **Current implementation:** released as `v1.0.0` — the correctness/security hardening and clean-clone provisioning release gates are closed (see `RELEASING.md`).
- **Deferred / post-v1:** multipart upload for files over 5 GiB, presence/live sync, revocable outside-group share links, search, and Cloudflare Images/Stream adapters. These are optional enhancements, not required for v1.

## 2. Goals & Non-Goals

### Goals

- Clone → deploy to your own Cloudflare account in well under an hour.
- Private media sharing within groups, gated to known identities.
- Zero egress cost on media (R2), low flat monthly cost per deployment.
- Single platform (Cloudflare) with native service bindings — no cross-vendor credentials for the core serving path.
- Sensible, documented configuration; secrets and live operational identifiers stay out of the public template.

### Non-Goals (v1)

- No public/anonymous sharing or unauthenticated links.
- No multi-tenant hosting / no central operator.
- No social features (likes/follows), no AI search/faces.
- No mobile-native app (responsive web only).
- No files over 5 GiB; multipart upload is a post-v1 enhancement candidate.
- No non-Cloudflare deployment target (may come later via adapters).

## 3. Personas

- **Operator/Deployer** — technical; clones the repo, owns a Cloudflare account, provisions resources, invites users, and administers groups.
- **Member** — invited end user; uploads, browses, views, downloads media within their group(s). Non-technical.

## 4. Deployment Model (BYO Cloudflare account)

A deployer needs only a **Cloudflare account**. The deployment is one Worker with static assets plus Cloudflare-managed data services:

1. Clone the repo.
2. Run `pnpm run setup` to create the **R2 bucket** and **D1 database**, apply bucket CORS rules, write the fresh database/account ids into the local `wrangler.jsonc`, and run D1 migrations. Setup does **not** seed members.
3. Run an initial `pnpm run deploy:bootstrap` (the pre-Access deploy) so the Worker exists and its `<name>.<subdomain>.workers.dev` URL is known.
4. Configure **Cloudflare Access** in front of that Worker URL: add the app, choose a login method (email one-time-PIN needs no external key; Google/GitHub login needs the deployer's own OAuth app), and add the allowed member emails.
5. Seed the first admin/group rows manually, then manage members and groups in the in-app Admin screen.
6. Optionally create R2 API credentials for direct-to-R2 uploads and a Cloudflare API token for Access allow-list sync.
7. Redeploy the single Worker. It serves the built web app, API, media serving, and access enforcement — there is no Pages project or second deploy target.

"Bring your own key" in practice means: **your own Cloudflare account**; optionally **your own OAuth app credentials** if you choose social login over email OTP; optionally **your own R2 API token** for direct upload signing; and optionally **your own Cloudflare API token** for Access allow-list sync. Storage and DB use native Worker bindings, so the serving path does not depend on long-lived storage API keys.

## 5. Functional Requirements (v1 feature set)

### F1. Access & authentication

- App is gated by Cloudflare Access; only allowed identities can load it.
- Every `/api/*` request carries a verifiable Access JWT; the Worker derives the member's email from it.
- Local development may use an explicit stubbed identity; the stub is never production configuration.
- _Accept:_ an un-invited email cannot reach any media or API.

### F2. Users & groups

- Groups are data (D1 rows), not hardcoded; a deployment can have N groups.
- Members map to one or more groups via a `memberships` table.
- A manual seed bootstraps the first operator/admin; after that the in-app Admin screen invites/removes members, creates/renames/deletes groups, toggles admins, and assigns membership.
- Optional Access allow-list sync keeps the outer gate aligned with D1 membership, but D1 remains authoritative.
- _Accept:_ a member sees only media in groups they belong to.

### F3. Upload

- Upload photos and videos from desktop and mobile web.
- Client generates `thumb` (max edge 320px) and `display` (max edge 1600px) for images and a poster frame for videos before upload. These dimensions are fixed v1 constants in `packages/shared/src/constants.ts`, not per-deployment configuration.
- When R2 credentials are configured, files go **directly to R2** via presigned single PUTs; only metadata round-trips through the Worker. Without those credentials, the same contract falls back to same-origin Worker proxy uploads.
- v1 enforces a 5 GiB per-file ceiling (`MAX_UPLOAD_BYTES=5368709120`). Multipart upload for larger files is post-v1 scope.
- Upload progress is shown; failed uploads are retryable.
- _Accept:_ a 500 MB video uploads without proxying bytes through the Worker when direct-to-R2 credentials are configured.

### F4. Browse / gallery

- Per-group grid of thumbnails, newest first, lazy-loaded.
- Switch between the groups the member belongs to.
- _Accept:_ grid loads only thumbnails, never originals.

### F5. View / playback

- Lightbox shows the `display` size; explicit action fetches the true `original`.
- Video plays with HTTP range support (seeking, progressive playback).
- _Accept:_ seeking a video does not download the whole file first.

### F6. Download

- Single-file download of the original.
- Bulk "download all / download selection":
  - Desktop: client-side streaming ZIP to disk where supported.
  - Mobile / whole-group archives: Worker-generated streaming ZIP (store mode) handed to the OS download manager; archives bounded into chunks for resumability.
- _Accept:_ bulk download incurs no egress charge and does not exhaust Worker memory.

### F7. Manage / delete

- Uploader (and operator/admin) can delete a media item; deletion removes the D1 row and all R2 keys for that item.
- Edit caption.
- Admin deletion of a member or group cascades the dependent media/membership rows explicitly and durably queues the associated R2 objects for best-effort, retryable cleanup; blob-cleanup failures are observable rather than leaving dangling D1 rows or silent orphans.
- Abandoned pending uploads are expired by the storage reconciler, and unreferenced R2 objects are swept from the app's dedicated bucket.
- _Accept:_ deletion removes original, display, and thumb from R2 in the normal path, with failures retried by reconciliation.

### F8. Metadata

- Per item: group, uploader, kind, dimensions/duration, caption, original file name, content type, byte size, created date.

### F9. Optional read-only MCP endpoint (agent access)

- Operators may opt in to an MCP endpoint (`/mcp`, `MCP_ENABLED=true`) so agent clients can browse group libraries and read bounded thumb/display derivatives through the same membership authorization as the web app.
- Read-only by design: no upload, mutation, or admin surface is exposed; originals are never streamed through MCP resource reads.
- Disabled by default and protected by the same Access gate as `/api/*`; operators enable it deliberately (see `DEPLOY.md`).

## 6. Architecture & Stack

| Concern                  | Cloudflare service            | Role                                                                       |
| ------------------------ | ----------------------------- | -------------------------------------------------------------------------- |
| Frontend + API + serving | Workers (+ static assets)     | Web app, metadata API, media serving, access enforcement; R2 + D1 bindings |
| Auth                     | Access (Zero Trust)           | Gates app to invited identities; issues per-request JWT                    |
| Metadata DB              | D1                            | Users, groups, memberships, media                                          |
| Blob storage             | R2                            | Originals + derived sizes; free egress                                     |
| (Post-v1) thumbnails     | Images                        | On-the-fly resizing if client-side generation is dropped                   |
| (Post-v1) video at scale | Stream                        | Adaptive bitrate if direct MP4 is outgrown                                 |
| (Post-v1) presence       | Durable Objects / PartyServer | Live "who's viewing", live new-item push                                   |

### Access-control model

1. **Org gate (Access):** only invited identities load the app.
2. **Per-group enforcement (Worker + D1):** Worker verifies the JWT, resolves the member's groups, and filters all queries/serving to those groups. D1 has no row-level security, so this filter lives explicitly in the Worker — the single trusted enforcement point.

Because all media is served through the Worker and the Worker sits behind Access, copied media URLs are useless outside the org. No presigned-URL leak window exists in the viewing path. Presigned URLs are used only for browser→R2 uploads.

### Data model

**D1**

- `users` — id, email, is_admin, created_at
- `groups` — id, name
- `memberships` — user_id, group_id
- `media` — id, group_id, uploader_id, kind, r2_key_original, r2_key_display, r2_key_thumb, width, height, duration, caption, file_name, content_type, size_bytes, created_at

**R2** (private bucket, prefix per group)

```
<group_id>/<media_id>/original.<ext>
<group_id>/<media_id>/display.jpg
<group_id>/<media_id>/thumb.jpg
```

### Key flows

- **Upload:** derive sizes client-side → request upload URLs (Worker checks group) → PUT to R2 directly or through the same-origin proxy fallback → insert media row after verifying object metadata.
- **View:** query media (Worker filters to member's groups) → `<img>/<video>` hit the Worker → stream from R2 with range support → edge-cache thumb/display.
- **Bulk download:** desktop client-side zip; mobile/whole-group Worker-streamed zip to the OS download manager.
- **Admin membership change:** write D1 first (authoritative), then best-effort Cloudflare Access allow-list sync when configured.

## 7. Configuration & Secrets

The public repo is a template. The committed `wrangler.template.jsonc` contains bindings, non-secret defaults, and placeholder/empty deployment-specific values only; the real `wrangler.jsonc` is generated per-operator, gitignored, and never committed.

- `wrangler` bindings: R2 bucket, D1 database, static assets.
- Vars: Access team/AUD (+ optional app/policy pins), Cloudflare account id, bucket name, upload size ceiling, and the MCP opt-in/cap toggles. File-type allowlists and derivative size tiers are fixed shared constants, not deployment vars. These values are not secret, but live instances are deployment-specific and should remain local to the operator's working copy or private fork.
- Secrets: R2 upload-signing credentials and the optional Cloudflare API token go through `wrangler secret put` / `.dev.vars`; they are never committed.
- Access: application + policy (allowed emails) configured in the Cloudflare dashboard or via API; the Worker validates the Access JWT against the account's public keys.
- D1 migrations are applied by `pnpm run setup` (or the explicit migration commands); member/group seeding is a separate manual bootstrap step.
- Optional post-v1 services (Durable Objects, Images, Stream) would add their own bindings/secrets when implemented.

## 8. Repo Structure

```
/apps/web        # frontend (built and served as static assets by the Worker)
/apps/worker     # Worker: API, serving, access enforcement
/packages/shared # shared types + Zod API contracts
/migrations      # D1 schema
/wrangler.template.jsonc # depersonalized bindings/vars template
/wrangler.jsonc  # generated gitignored local overlay (no secrets)
/scripts/setup   # provisioning helper (create R2/D1, CORS, migrations)
README + DEPLOY  # clone-to-deploy guide
SECURITY.md      # vulnerability reporting policy
RELEASING.md     # release/tagging and repository governance policy
LICENSE          # MIT
```

## 9. Cost Model (per deployment, paid by the deployer)

_Point-in-time, late-2026; deployers should verify current pricing._

| Service   | Plan / usage                            | Est. monthly       |
| --------- | --------------------------------------- | ------------------ |
| Access    | Free (≤50 users)                        | $0                 |
| D1        | Free tier                               | $0                 |
| R2        | ~100 GB, free egress                    | ~$1.35             |
| Workers   | Paid (CPU headroom for server-side ZIP) | $5.00              |
| **Total** |                                         | **~$6.35 / month** |

Workers can stay free (100k req/day) if the free CPU/request limits fit the deployment and server-side bulk ZIP usage is limited, dropping the baseline to roughly $1.35/month for 100 GB stored. Post-v1 presence/Durable Objects or heavier ZIP usage may require Workers Paid.

## 10. Milestones

- **M1 — Personal MVP (all-Cloudflare).** F1–F8 working for the author's own deployment. Implemented and released in `v1.0.0`.
- **M2 — OSS-ready.** Clean README + DEPLOY guide, scripted provisioning, sensible defaults, admin UI for invites/groups, MIT LICENSE + CONTRIBUTING. Implemented and released in `v1.0.0`, including fresh-clone provisioning validation and the operator-overlay sync pattern.
- **M3 — Post-v1 optional layers.** Multipart upload for >5 GiB files, presence/live sync, revocable outside-group share links, search, Cloudflare Images/Stream adapters.

## 11. Open Questions / Future

- **Multipart demand:** whether real deployments need files over 5 GiB enough to justify R2 multipart upload complexity.
- **Membership in the JWT?** Caching groups in the token avoids a D1 hit per request but delays membership changes until refresh — define TTL/refresh behavior if needed.
- **Outside-group sharing:** explicit, revocable share-link mechanism (D1 share record + long-lived signed URL), kept separate from in-app viewing. (M3)
- **Managed derivatives:** switch to Cloudflare Images if client-side generation is inconsistent across devices.
- **Video at scale:** adopt Cloudflare Stream if adaptive bitrate becomes necessary.
- **Portability:** abstract the storage/DB/auth layer behind interfaces so non-Cloudflare adapters (e.g. S3 + Postgres + OIDC) become possible without rewriting the app.

License is decided: **MIT**.
