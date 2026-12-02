/**
 * API contracts — request/response shapes shared by web and worker.
 *
 * Working principle (DEVELOPMENT.md): contracts first. Zod schemas are the single
 * source of truth; TS types are inferred from them so the wire format and the
 * compile-time types can never drift.
 *
 * Phase 2 LOCKS the upload/serve contracts below. Additive changes only.
 *
 * Endpoint map (all under `/api`, all behind Cloudflare Access except /health):
 *   GET    /health                     → HealthResponse        (public liveness + deploy stamp)
 *   GET    /me                         → MeResponse            (F1, F2)
 *   POST   /uploads/presign            → PresignUploadResponse (F3)
 *   PUT    /upload-proxy/:groupId/:mediaId/:fileName            (F3 fallback —
 *            same-origin upload path used when R2 S3 credentials are not
 *            configured, e.g. local dev; body = raw bytes; path params are
 *            percent-encoded when targets are constructed)
 *   POST   /media                      → Media                 (F3 finalize)
 *   GET    /groups/:groupId/media      → ListMediaResponse     (F4)
 *   GET    /media/:id/:tier            → bytes                 (F5; tier = thumb|display|original)
 *   GET    /media/:id/download         → bytes, attachment     (F6)
 *   GET    /groups/:id/archive/info    → ArchiveInfoResponse   (F6; creates a
 *            materialized snapshot plan for bulk download)
 *   GET    /groups/:id/archive?plan=…&part=N → application/zip (F6 bulk; or
 *            ?ids=a,b,c for a bounded selection — byte stream, no envelope)
 *   PATCH  /media/:id                  → Media                 (F7 caption)
 *   DELETE /media/:id                  → OkResponse            (F7)
 *
 *   Admin (F2) — all under /api/admin, gated to `isAdmin` members:
 *   GET    /admin/overview                   → AdminOverviewResponse
 *   POST   /admin/users                      → CreateUserResponse   (invite)
 *   PATCH  /admin/users/:id                  → AdminUser            (toggle admin)
 *   DELETE /admin/users/:id                  → DeleteUserResponse   (remove member)
 *   PUT    /admin/users/:id/groups/:groupId  → OkResponse           (assign)
 *   DELETE /admin/users/:id/groups/:groupId  → OkResponse           (unassign)
 *   POST   /admin/groups                     → AdminGroup           (create)
 *   PATCH  /admin/groups/:id                 → AdminGroup           (rename)
 *   DELETE /admin/groups/:id                 → OkResponse           (delete)
 *   POST   /admin/reconcile                  → ReconcileReport      (storage sweep)
 */
import { z } from 'zod'
import type { Media } from './types.js'
import {
  ALLOWED_ORIGINAL_TYPES,
  LIST_MAX_LIMIT,
  MAX_CAPTION_LENGTH,
  MAX_FILE_NAME_LENGTH,
  MAX_GROUP_NAME_LENGTH,
} from './constants.js'

/** Standard error envelope returned by every failing endpoint. */
export const ApiErrorSchema = z.object({
  error: z.string(),
  message: z.string().optional(),
})
export type ApiError = z.infer<typeof ApiErrorSchema>

export const OkResponseSchema = z.object({ ok: z.literal(true) })
export type OkResponse = z.infer<typeof OkResponseSchema>

/**
 * `GET /api/health` — liveness plus the deployment stamp, used by post-deploy
 * smoke checks. Deliberately public inside the Worker: it exposes no member,
 * group, media, or account data — only which build is serving.
 */
export const HealthResponseSchema = z.object({
  ok: z.literal(true),
  service: z.string(),
  /** Semver-ish build stamp, for example `0.0.0+94b891a`; `dev` when uninjected. */
  version: z.string().min(1),
  /** Full git commit SHA when the deployment was stamped from a git checkout. */
  commit: z.string().min(1),
})
export type HealthResponse = z.infer<typeof HealthResponseSchema>

// --- Identity (F1, F2) ------------------------------------------------------

export const GroupSchema = z.object({
  id: z.string(),
  name: z.string(),
})

export const UserSchema = z.object({
  id: z.string(),
  email: z.email(),
  isAdmin: z.boolean(),
})

/** `GET /api/me` — the signed-in member's identity and resolved groups. */
export const MeResponseSchema = z.object({
  user: UserSchema,
  groups: z.array(GroupSchema),
})
export type MeResponse = z.infer<typeof MeResponseSchema>

// --- Media (wire shape) -----------------------------------------------------

export const MediaKindSchema = z.enum(['photo', 'video'])
export const SizeTierSchema = z.enum(['thumb', 'display', 'original'])

export const MediaSchema = z.object({
  id: z.string(),
  groupId: z.string(),
  uploaderId: z.string(),
  uploaderEmail: z.string(),
  kind: MediaKindSchema,
  width: z.number().int().positive().nullable(),
  height: z.number().int().positive().nullable(),
  /** Seconds, videos only. */
  duration: z.number().positive().nullable(),
  caption: z.string().max(MAX_CAPTION_LENGTH).nullable(),
  fileName: z.string().min(1).max(MAX_FILE_NAME_LENGTH),
  contentType: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  createdAt: z.string(),
})

/** Compile-time drift guard: the Zod schema must produce exactly the `Media` wire type. */
type AssertExact<A, B> = A extends B ? (B extends A ? true : never) : never
const _mediaWireGuard: AssertExact<Media, z.infer<typeof MediaSchema>> = true
void _mediaWireGuard

// --- Upload (F3) — LOCKED in Phase 2 ----------------------------------------

/** File extension of the original, e.g. "jpg", "mp4". Lowercase, no dot. */
export const OriginalExtSchema = z.string().regex(/^[a-z0-9]{1,8}$/)

/**
 * `POST /api/uploads/presign` — request upload targets for one media item
 * (original + the two client-generated derivatives). Worker checks group
 * membership, validates type/size, and allocates the media id + R2 keys.
 */
export const PresignUploadRequestSchema = z.object({
  groupId: z.string().min(1),
  kind: MediaKindSchema,
  originalContentType: z.enum(ALLOWED_ORIGINAL_TYPES),
  originalExt: OriginalExtSchema,
  originalSizeBytes: z.number().int().positive(),
})
export type PresignUploadRequest = z.infer<typeof PresignUploadRequestSchema>

/**
 * One upload target. `url` is either an absolute presigned R2 (S3 API) URL —
 * bytes go directly to R2, never through the Worker — or a relative
 * `/api/upload-proxy/...` URL when S3 credentials are not configured.
 * The client must PUT with exactly `headers` set (plus Content-Type) and must
 * treat `url` as opaque rather than constructing or rewriting it client-side.
 */
export const UploadTargetSchema = z.object({
  url: z.string(),
  method: z.literal('PUT'),
  headers: z.record(z.string(), z.string()),
})
export type UploadTarget = z.infer<typeof UploadTargetSchema>

export const PresignUploadResponseSchema = z.object({
  mediaId: z.string(),
  uploads: z.object({
    original: UploadTargetSchema,
    display: UploadTargetSchema,
    thumb: UploadTargetSchema,
  }),
})
export type PresignUploadResponse = z.infer<typeof PresignUploadResponseSchema>

/**
 * `POST /api/media` — finalize after all three PUTs succeed. Worker verifies
 * the pending session allocated at presign, validates all three object heads
 * (including the original's exact claimed size), and atomically inserts the
 * media row while retiring the session. Client-measured metadata
 * (dimensions/duration) is trusted within the group.
 */
export const CreateMediaRequestSchema = z.object({
  mediaId: z.guid(),
  groupId: z.string().min(1),
  kind: MediaKindSchema,
  originalExt: OriginalExtSchema,
  originalContentType: z.enum(ALLOWED_ORIGINAL_TYPES),
  fileName: z.string().min(1).max(MAX_FILE_NAME_LENGTH),
  width: z.number().int().positive().nullable(),
  height: z.number().int().positive().nullable(),
  duration: z.number().positive().nullable(),
  caption: z.string().max(MAX_CAPTION_LENGTH).nullable().optional(),
})
export type CreateMediaRequest = z.infer<typeof CreateMediaRequestSchema>
// → responds with MediaSchema

// --- Browse (F4) -------------------------------------------------------------

/**
 * `GET /api/groups/:groupId/media?limit=&cursor=` — group-filtered, newest
 * first. `cursor` is an opaque token from a previous response.
 */
export const ListMediaQuerySchema = z.object({
  limit: z.coerce.number().int().positive().max(LIST_MAX_LIMIT).optional(),
  cursor: z.string().optional(),
})
export type ListMediaQuery = z.infer<typeof ListMediaQuerySchema>

export const ListMediaResponseSchema = z.object({
  items: z.array(MediaSchema),
  /** Pass as `cursor` to fetch the next page; null = no more items. */
  nextCursor: z.string().nullable(),
})
export type ListMediaResponse = z.infer<typeof ListMediaResponseSchema>

// --- Bulk archive (F6) ---------------------------------------------------------
//
// `GET /api/groups/:id/archive/info` materializes a snapshot plan and answers
// with its opaque `planId`; the client then links out to
// `GET /api/groups/:id/archive?plan=…&part=N` (mobile / browsers without the
// File System Access API — the zip lands in the OS download manager) or streams
// the same items into a client-side zip (desktop). Plans are bound to the
// member who created them and authorization is re-checked on every part
// request. Every part of one plan uses exactly the same ordered item-id list:
// uploads after plan creation never join the plan, and deletes never shift
// neighboring items across part boundaries. Rows deleted after planning are
// omitted in place on later part requests (so part metadata describes the
// original snapshot while the emitted zip is exact for the rows actually
// streamed). If a delete is still mid-flight — the row remains but its object
// has already been purged — the zip stream fails rather than producing a
// truncated but apparently complete archive.
//
// `GET /api/groups/:id/archive?ids=` is the bounded-selection variant of the
// same worker stream. Selections are limited by count and must fit within one
// archive's byte-partition budget. As with bulk parts, a single indivisible
// item larger than that budget may occupy the archive alone; multi-item
// selections that would require additional parts are rejected so the client can
// ask the member to split the selection. Both produce the store-mode zip from
// shared/zip.ts.

/** Machine-readable `error` when a selection exceeds ARCHIVE_MAX_SELECTION_IDS. */
export const ARCHIVE_SELECTION_COUNT_LIMIT_ERROR = 'archive_selection_count_limit_exceeded'
/** Machine-readable `error` when a multi-item selection does not fit one archive byte budget. */
export const ARCHIVE_SELECTION_BYTE_LIMIT_ERROR = 'archive_selection_byte_limit_exceeded'
/** Machine-readable `error` when a plan id is unknown, malformed, or not usable by this member. */
export const ARCHIVE_PLAN_NOT_FOUND_ERROR = 'archive_plan_not_found'
/** Machine-readable `error` when a snapshot plan is past its expiresAt instant (HTTP 410). */
export const ARCHIVE_PLAN_EXPIRED_ERROR = 'archive_plan_expired'

export const ArchivePartSchema = z.object({
  /** 1-based part index for `?part=`. */
  part: z.number().int().positive(),
  itemCount: z.number().int().nonnegative(),
  /** Sum of the originals' bytes in this part. */
  bytes: z.number().int().nonnegative(),
  /** Exact byte size of the emitted zip (headers + data + central directory). */
  zipBytes: z.number().int().nonnegative(),
})
export type ArchivePart = z.infer<typeof ArchivePartSchema>

export const ArchiveInfoResponseSchema = z.object({
  /**
   * Opaque snapshot-plan token. Pass it verbatim as `plan` on archive part
   * requests; clients must not parse or construct it themselves.
   */
  planId: z.string().min(1),
  /** ISO 8601 instant after which the worker refuses part requests for this plan. */
  expiresAt: z.string().min(1),
  itemCount: z.number().int().nonnegative(),
  /** Sum of all originals' bytes in the snapshot. */
  totalBytes: z.number().int().nonnegative(),
  /** Parts in newest-first snapshot order; a client downloads them in sequence. */
  parts: z.array(ArchivePartSchema),
})
export type ArchiveInfoResponse = z.infer<typeof ArchiveInfoResponseSchema>

// --- Manage (F7) -------------------------------------------------------------

/** `PATCH /api/media/:id` — caption edit (uploader or admin). */
export const UpdateMediaRequestSchema = z.object({
  caption: z.string().max(MAX_CAPTION_LENGTH).nullable(),
})
export type UpdateMediaRequest = z.infer<typeof UpdateMediaRequestSchema>
// → responds with MediaSchema

// --- Admin (F2) — invites + group assignment, `isAdmin` members only ---------

/**
 * Outcome of a Cloudflare Access allow-list sync attempt (invite/remove also
 * push the email to the Access policy when an API token is configured):
 * - `synced`   — the Access policy was updated (or already in the wanted state).
 * - `skipped`  — sync is configured but the change was a no-op there (e.g.
 *                removing an email that's allowed via a domain/everyone rule,
 *                not an individual entry).
 * - `disabled` — no Access API token configured; D1 is the only gate touched.
 * - `failed`   — the Access API call errored; D1 was still updated (it is the
 *                authoritative gate). The operator should reconcile by hand.
 */
export const AccessSyncStatusSchema = z.enum(['synced', 'skipped', 'disabled', 'failed'])
export type AccessSyncStatus = z.infer<typeof AccessSyncStatusSchema>

export const AdminGroupSchema = z.object({
  id: z.string(),
  name: z.string(),
  /** Members assigned to this group. */
  memberCount: z.number().int().nonnegative(),
  /** Media items in this group (deleting the group deletes them all). */
  mediaCount: z.number().int().nonnegative(),
})
export type AdminGroup = z.infer<typeof AdminGroupSchema>

export const AdminUserSchema = z.object({
  id: z.string(),
  email: z.email(),
  isAdmin: z.boolean(),
  createdAt: z.string(),
  /** Groups this member belongs to. */
  groupIds: z.array(z.string()),
  /** Media this member has uploaded (deleting the member deletes them all). */
  mediaCount: z.number().int().nonnegative(),
  /**
   * Whether this member's email is in the Cloudflare Access allow-list — lets
   * the operator spot drift between D1 membership and the org gate. `null` when
   * Access sync is not configured (the allow-list can't be read).
   */
  inAccessList: z.boolean().nullable(),
})
export type AdminUser = z.infer<typeof AdminUserSchema>

/** Deployment-wide Access integration status, surfaced so the UI can guide the operator. */
export const AdminAccessStatusSchema = z.object({
  /** True when an API token + account/app config let the Worker edit the Access policy. */
  syncEnabled: z.boolean(),
  /** True when the allow-list could actually be read this request (drives `inAccessList`). */
  listAvailable: z.boolean(),
  /** Human-readable note when sync is off or the allow-list couldn't be read. */
  message: z.string().optional(),
})
export type AdminAccessStatus = z.infer<typeof AdminAccessStatusSchema>

/** `GET /api/admin/overview` — everything the admin screen renders in one round-trip. */
export const AdminOverviewResponseSchema = z.object({
  users: z.array(AdminUserSchema),
  groups: z.array(AdminGroupSchema),
  access: AdminAccessStatusSchema,
})
export type AdminOverviewResponse = z.infer<typeof AdminOverviewResponseSchema>

/**
 * `POST /api/admin/users` — invite a member (and optionally assign groups).
 * Email is trimmed + lowercased *before* validation so a pasted address with
 * stray spaces or mixed case is accepted and stored in the canonical form the
 * Access middleware compares against (it lowercases the JWT email).
 */
export const CreateUserRequestSchema = z.object({
  email: z.string().trim().toLowerCase().pipe(z.email()),
  isAdmin: z.boolean().optional(),
  groupIds: z.array(z.string()).optional(),
})
export type CreateUserRequest = z.infer<typeof CreateUserRequestSchema>

export const CreateUserResponseSchema = z.object({
  user: AdminUserSchema,
  accessSync: AccessSyncStatusSchema,
  /** Context when accessSync is `skipped`/`failed`/`disabled`. */
  accessMessage: z.string().optional(),
})
export type CreateUserResponse = z.infer<typeof CreateUserResponseSchema>

/** `PATCH /api/admin/users/:id` — promote/demote an admin. → AdminUser */
export const UpdateUserRequestSchema = z.object({
  isAdmin: z.boolean(),
})
export type UpdateUserRequest = z.infer<typeof UpdateUserRequestSchema>

/** `DELETE /api/admin/users/:id` — remove a member (cascades their media + memberships). */
export const DeleteUserResponseSchema = z.object({
  ok: z.literal(true),
  accessSync: AccessSyncStatusSchema,
  accessMessage: z.string().optional(),
})
export type DeleteUserResponse = z.infer<typeof DeleteUserResponseSchema>

/**
 * `POST /api/admin/reconcile` — run the storage reconciler on demand. The same
 * sweep also runs from the Worker's cron trigger. Counts are best-effort work
 * accounting for this run, not a consistency proof; `purgeTasksRemaining` is
 * the operator-facing signal when R2 cleanup needs a later retry.
 */
export const ReconcileReportSchema = z.object({
  startedAt: z.string(),
  /** Expired upload sessions considered in this run (bounded batch). */
  expiredUploadSessionsFound: z.number().int().nonnegative(),
  /** Expired sessions whose rows were atomically swapped for purge tasks. */
  expiredUploadSessionsReaped: z.number().int().nonnegative(),
  /** Purge-task keys whose R2 deletion was attempted in this run. */
  purgeTasksAttempted: z.number().int().nonnegative(),
  /** Purge-task keys in batches where R2 delete succeeded (missing keys included). */
  purgeTasksPurged: z.number().int().nonnegative(),
  /** Purge-task keys in batches where R2 delete threw; they remain queued. */
  purgeTasksFailed: z.number().int().nonnegative(),
  /** Durable purge tasks still queued after this run. */
  purgeTasksRemaining: z.number().int().nonnegative(),
  /** R2 objects inspected by the whole-bucket orphan scan. */
  orphanObjectsScanned: z.number().int().nonnegative(),
  /** Scanned objects with no media/session/purge-task reference, newly queued. */
  orphanObjectsQueued: z.number().int().nonnegative(),
})
export type ReconcileReport = z.infer<typeof ReconcileReportSchema>

/** `POST /api/admin/groups` — create a group. → AdminGroup */
export const CreateGroupRequestSchema = z.object({
  name: z.string().trim().min(1).max(MAX_GROUP_NAME_LENGTH),
})
export type CreateGroupRequest = z.infer<typeof CreateGroupRequestSchema>

/** `PATCH /api/admin/groups/:id` — rename a group. → AdminGroup */
export const UpdateGroupRequestSchema = z.object({
  name: z.string().trim().min(1).max(MAX_GROUP_NAME_LENGTH),
})
export type UpdateGroupRequest = z.infer<typeof UpdateGroupRequestSchema>
