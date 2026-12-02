/**
 * D1 access layer — every SQL statement and the snake_case ↔ camelCase seam
 * live here, so route handlers only ever see typed rows and wire-shaped
 * objects. All values go through `.bind()`; string-built SQL is limited to
 * static pagination/cascade fragments assembled from module-local constants,
 * never user data.
 */
import type { Group, Media, MediaKind } from '@cf-mediashare/shared'
import type { CursorPosition } from './cursor.js'
import type { MediaKeys } from './keys.js'

/** `users` row. */
export interface UserRow {
  id: string
  email: string
  /** SQLite boolean: 0 | 1. */
  is_admin: number
}

/** `media` row joined with the uploader's email (the wire shape needs it). */
export interface MediaRow {
  id: string
  group_id: string
  uploader_id: string
  uploader_email: string
  /** Narrowed by the CHECK constraint in 0001_init.sql. */
  kind: MediaKind
  r2_key_original: string
  r2_key_display: string
  r2_key_thumb: string
  width: number | null
  height: number | null
  duration: number | null
  caption: string | null
  file_name: string
  content_type: string
  size_bytes: number
  created_at: string
}

/**
 * `upload_sessions` row. Sessions are worker-internal: they make a presigned
 * upload first-class before finalize without putting pending rows in the
 * gallery-facing `media` table.
 */
export interface UploadSessionRow {
  media_id: string
  group_id: string
  uploader_id: string
  kind: MediaKind
  r2_key_original: string
  r2_key_display: string
  r2_key_thumb: string
  original_ext: string
  original_content_type: string
  claimed_size_bytes: number
  created_at: string
}

/** `r2_purge_tasks` row — durable retry state for best-effort blob deletes. */
export interface PurgeTaskRow {
  r2_key: string
  source: string
  attempts: number
  last_error: string | null
  created_at: string
}

/** One shared projection for every media read so the row type can't drift per query. */
const MEDIA_SELECT = `
  SELECT
    m.id, m.group_id, m.uploader_id, u.email AS uploader_email, m.kind,
    m.r2_key_original, m.r2_key_display, m.r2_key_thumb,
    m.width, m.height, m.duration, m.caption,
    m.file_name, m.content_type, m.size_bytes, m.created_at
  FROM media m
  JOIN users u ON u.id = m.uploader_id`

/** D1 row → wire Media. R2 keys deliberately do not cross this boundary. */
export function rowToMedia(row: MediaRow): Media {
  return {
    id: row.id,
    groupId: row.group_id,
    uploaderId: row.uploader_id,
    uploaderEmail: row.uploader_email,
    kind: row.kind,
    width: row.width,
    height: row.height,
    duration: row.duration,
    caption: row.caption,
    fileName: row.file_name,
    contentType: row.content_type,
    sizeBytes: row.size_bytes,
    createdAt: row.created_at,
  }
}

/**
 * Email lookup canonicalizes both sides at comparison time. Invites already
 * store lowercase (the contract transforms them), while lower() here keeps
 * legacy/manual mixed-case seed rows reachable as the operator docs promise.
 * If an operator ever created case-only duplicates, the canonical lowercase row
 * deterministically wins over the legacy spelling.
 */
export async function getUserByEmail(db: D1Database, email: string): Promise<UserRow | null> {
  const normalized = email.trim().toLowerCase()
  return db
    .prepare(
      `SELECT id, email, is_admin FROM users
       WHERE lower(email) = ?
       ORDER BY (email = ?) DESC, email
       LIMIT 1`,
    )
    .bind(normalized, normalized)
    .first<UserRow>()
}

/**
 * The per-group enforcement primitive (PRD §6): D1 has no row-level security,
 * so every group-scoped route asks this question explicitly. A nonexistent
 * group is indistinguishable from a group you're not in — both answer "no",
 * which is what lets routes return 403 without leaking group existence.
 */
export async function isMember(db: D1Database, userId: string, groupId: string): Promise<boolean> {
  const row = await db
    .prepare('SELECT 1 FROM memberships WHERE user_id = ? AND group_id = ?')
    .bind(userId, groupId)
    .first()
  return row !== null
}

export async function listGroupsForUser(db: D1Database, userId: string): Promise<Group[]> {
  const { results } = await db
    .prepare(
      `SELECT g.id, g.name
       FROM groups g
       JOIN memberships ms ON ms.group_id = g.id
       WHERE ms.user_id = ?
       ORDER BY g.name`,
    )
    .bind(userId)
    .all<Group>()
  return results
}

export async function getMediaById(db: D1Database, id: string): Promise<MediaRow | null> {
  return db.prepare(`${MEDIA_SELECT} WHERE m.id = ?`).bind(id).first<MediaRow>()
}

/**
 * Keyset pagination, newest first, riding the (group_id, created_at DESC,
 * id DESC) index. Callers pass limit+1 so "is there another page?" needs no
 * COUNT round-trip.
 */
export async function listGroupMedia(
  db: D1Database,
  groupId: string,
  limitPlusOne: number,
  cursor: CursorPosition | null,
): Promise<MediaRow[]> {
  const order = ' ORDER BY m.created_at DESC, m.id DESC LIMIT ?'
  const stmt = cursor
    ? db
        .prepare(
          `${MEDIA_SELECT} WHERE m.group_id = ? AND (m.created_at < ? OR (m.created_at = ? AND m.id < ?))${order}`,
        )
        .bind(groupId, cursor.createdAt, cursor.createdAt, cursor.id, limitPlusOne)
    : db.prepare(`${MEDIA_SELECT} WHERE m.group_id = ?${order}`).bind(groupId, limitPlusOne)
  const { results } = await stmt.all<MediaRow>()
  return results
}

export interface InsertMediaParams {
  id: string
  groupId: string
  uploaderId: string
  kind: MediaKind
  keys: MediaKeys
  width: number | null
  height: number | null
  duration: number | null
  caption: string | null
  fileName: string
  contentType: string
  /** Server-measured via R2 head(), never the client's claim. */
  sizeBytes: number
}

export interface InsertUploadSessionParams {
  mediaId: string
  groupId: string
  uploaderId: string
  kind: MediaKind
  keys: MediaKeys
  originalExt: string
  originalContentType: string
  claimedSizeBytes: number
}

/** Create the pending-upload row allocated by presign. */
export async function insertUploadSession(
  db: D1Database,
  p: InsertUploadSessionParams,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO upload_sessions (
         media_id, group_id, uploader_id, kind,
         r2_key_original, r2_key_display, r2_key_thumb,
         original_ext, original_content_type, claimed_size_bytes
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      p.mediaId,
      p.groupId,
      p.uploaderId,
      p.kind,
      p.keys.original,
      p.keys.display,
      p.keys.thumb,
      p.originalExt,
      p.originalContentType,
      p.claimedSizeBytes,
    )
    .run()
}

export async function getUploadSessionById(
  db: D1Database,
  mediaId: string,
): Promise<UploadSessionRow | null> {
  return db
    .prepare(
      `SELECT media_id, group_id, uploader_id, kind,
              r2_key_original, r2_key_display, r2_key_thumb,
              original_ext, original_content_type, claimed_size_bytes, created_at
       FROM upload_sessions
       WHERE media_id = ?`,
    )
    .bind(mediaId)
    .first<UploadSessionRow>()
}

/**
 * Atomically turn a validated upload session into gallery media. The INSERT is
 * conditional on the session still existing and the DELETE of that session is
 * in the same D1 batch, so a reconciler/cascade cannot delete the session and
 * purge its objects in the gap between those two writes. Returns false when
 * the session disappeared before this batch ran (the caller then applies the
 * usual idempotent-finalize lookup).
 */
export async function finalizeMediaSession(db: D1Database, p: InsertMediaParams): Promise<boolean> {
  const [inserted] = await db.batch([
    db
      .prepare(
        `INSERT INTO media (
           id, group_id, uploader_id, kind,
           r2_key_original, r2_key_display, r2_key_thumb,
           width, height, duration, caption,
           file_name, content_type, size_bytes
         )
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
         WHERE EXISTS (
           SELECT 1 FROM upload_sessions
           WHERE media_id = ? AND group_id = ? AND uploader_id = ?
         )`,
      )
      .bind(
        p.id,
        p.groupId,
        p.uploaderId,
        p.kind,
        p.keys.original,
        p.keys.display,
        p.keys.thumb,
        p.width,
        p.height,
        p.duration,
        p.caption,
        p.fileName,
        p.contentType,
        p.sizeBytes,
        p.id,
        p.groupId,
        p.uploaderId,
      ),
    db.prepare('DELETE FROM upload_sessions WHERE media_id = ?').bind(p.id),
  ])
  return (inserted?.meta.changes ?? 0) > 0
}

export async function updateMediaCaption(
  db: D1Database,
  id: string,
  caption: string | null,
): Promise<void> {
  await db.prepare('UPDATE media SET caption = ? WHERE id = ?').bind(caption, id).run()
}

/**
 * Delete one media row while enqueueing its three blob keys in the same D1
 * batch. The row is authoritative; the durable tasks make the unavoidably
 * non-transactional R2 side retryable instead of silent.
 */
export async function deleteMediaAndEnqueuePurge(
  db: D1Database,
  id: string,
  keys: MediaKeys,
): Promise<void> {
  const task = (key: string) =>
    db
      .prepare('INSERT OR IGNORE INTO r2_purge_tasks (r2_key, source) VALUES (?, ?)')
      .bind(key, 'media_delete')
  await db.batch([
    task(keys.original),
    task(keys.display),
    task(keys.thumb),
    db.prepare('DELETE FROM media WHERE id = ?').bind(id),
  ])
}

/** Upload sessions older than the cutoff, oldest first, bounded per reconcile run. */
export async function listExpiredUploadSessions(
  db: D1Database,
  cutoffIso: string,
  limit: number,
): Promise<UploadSessionRow[]> {
  const { results } = await db
    .prepare(
      `SELECT media_id, group_id, uploader_id, kind,
              r2_key_original, r2_key_display, r2_key_thumb,
              original_ext, original_content_type, claimed_size_bytes, created_at
       FROM upload_sessions
       WHERE created_at < ?
       ORDER BY created_at, media_id
       LIMIT ?`,
    )
    .bind(cutoffIso, limit)
    .all<UploadSessionRow>()
  return results
}

/**
 * Reap one expired session by atomically swapping its row for purge tasks.
 * Each task insert is conditioned on the session still existing, so a finalize
 * that won the race cannot have its live media keys queued for deletion.
 * Returns true only when this call deleted the session row.
 */
export async function reapUploadSession(
  db: D1Database,
  session: UploadSessionRow,
  source = 'expired_upload',
): Promise<boolean> {
  const taskIfSessionExists = (key: string) =>
    db
      .prepare(
        `INSERT OR IGNORE INTO r2_purge_tasks (r2_key, source)
         SELECT ?, ?
         WHERE EXISTS (SELECT 1 FROM upload_sessions WHERE media_id = ?)`,
      )
      .bind(key, source, session.media_id)
  const results = await db.batch([
    taskIfSessionExists(session.r2_key_original),
    taskIfSessionExists(session.r2_key_display),
    taskIfSessionExists(session.r2_key_thumb),
    db.prepare('DELETE FROM upload_sessions WHERE media_id = ?').bind(session.media_id),
  ])
  return (results[3]?.meta.changes ?? 0) > 0
}

// --- Durable R2 purge tasks + orphan detection ------------------------------

/** Keep generated multi-row INSERT/DELETE statements well below D1's bind limit. */
const PURGE_TASK_SQL_CHUNK = 50

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

/** Enqueue keys for best-effort R2 deletion. Existing tasks win by primary key. */
export async function enqueuePurgeTasks(
  db: D1Database,
  keys: string[],
  source: string,
): Promise<void> {
  for (const chunk of chunks([...new Set(keys)], PURGE_TASK_SQL_CHUNK)) {
    const placeholders = chunk.map(() => '(?, ?)').join(', ')
    await db
      .prepare(`INSERT OR IGNORE INTO r2_purge_tasks (r2_key, source) VALUES ${placeholders}`)
      .bind(...chunk.flatMap((key) => [key, source]))
      .run()
  }
}

export async function listPurgeTasks(db: D1Database, limit: number): Promise<PurgeTaskRow[]> {
  const { results } = await db
    .prepare(
      `SELECT r2_key, source, attempts, last_error, created_at
       FROM r2_purge_tasks
       ORDER BY created_at, r2_key
       LIMIT ?`,
    )
    .bind(limit)
    .all<PurgeTaskRow>()
  return results
}

export async function countPurgeTasks(db: D1Database): Promise<number> {
  const row = await db.prepare('SELECT COUNT(*) AS c FROM r2_purge_tasks').first<{ c: number }>()
  return row?.c ?? 0
}

/** Clear tasks after their R2 delete succeeded. Missing objects count as success. */
export async function deletePurgeTasks(db: D1Database, keys: string[]): Promise<void> {
  for (const chunk of chunks([...new Set(keys)], PURGE_TASK_SQL_CHUNK)) {
    const placeholders = chunk.map(() => '?').join(', ')
    await db
      .prepare(`DELETE FROM r2_purge_tasks WHERE r2_key IN (${placeholders})`)
      .bind(...chunk)
      .run()
  }
}

/** Record a failed purge attempt so operators can see *why* a key is still queued. */
export async function markPurgeTasksFailed(
  db: D1Database,
  keys: string[],
  message: string,
): Promise<void> {
  const truncated = message.slice(0, 500)
  for (const chunk of chunks([...new Set(keys)], PURGE_TASK_SQL_CHUNK)) {
    const placeholders = chunk.map(() => '?').join(', ')
    await db
      .prepare(
        `UPDATE r2_purge_tasks
         SET attempts = attempts + 1, last_error = ?
         WHERE r2_key IN (${placeholders})`,
      )
      .bind(truncated, ...chunk)
      .run()
  }
}

/**
 * Every key D1 currently considers legitimate or already slated for deletion.
 * The orphan scan starts from this set, then re-checks individual candidates at
 * enqueue time to avoid racing a just-created upload session.
 */
export async function listReferencedStorageKeys(db: D1Database): Promise<Set<string>> {
  const queries = [
    'SELECT r2_key_original AS r2_key FROM media',
    'SELECT r2_key_display AS r2_key FROM media',
    'SELECT r2_key_thumb AS r2_key FROM media',
    'SELECT r2_key_original AS r2_key FROM upload_sessions',
    'SELECT r2_key_display AS r2_key FROM upload_sessions',
    'SELECT r2_key_thumb AS r2_key FROM upload_sessions',
    'SELECT r2_key FROM r2_purge_tasks',
  ]
  const pages = await Promise.all(
    queries.map((query) => db.prepare(query).all<{ r2_key: string }>()),
  )
  return new Set(pages.flatMap(({ results }) => results.map((row) => row.r2_key)))
}

/** Point-in-time re-check used before treating an R2 object as orphaned. */
export async function isStorageKeyReferenced(db: D1Database, key: string): Promise<boolean> {
  const [media, session, task] = await Promise.all([
    db
      .prepare(
        `SELECT 1 FROM media
         WHERE r2_key_original = ? OR r2_key_display = ? OR r2_key_thumb = ?
         LIMIT 1`,
      )
      .bind(key, key, key)
      .first(),
    db
      .prepare(
        `SELECT 1 FROM upload_sessions
         WHERE r2_key_original = ? OR r2_key_display = ? OR r2_key_thumb = ?
         LIMIT 1`,
      )
      .bind(key, key, key)
      .first(),
    db.prepare('SELECT 1 FROM r2_purge_tasks WHERE r2_key = ? LIMIT 1').bind(key).first(),
  ])
  return media !== null || session !== null || task !== null
}

// --- Bulk archive (F6) -------------------------------------------------------

/** The five columns the archive endpoints need — no join, no derived keys. */
export interface ArchiveMediaRow {
  id: string
  file_name: string
  size_bytes: number
  r2_key_original: string
  created_at: string
}

const ARCHIVE_SELECT = 'SELECT id, file_name, size_bytes, r2_key_original, created_at FROM media'

/**
 * All of a group's media for archive planning/streaming, in the gallery's
 * (created_at DESC, id DESC) order so parts are deterministic and match what
 * the member just browsed.
 */
export async function listGroupMediaForArchive(
  db: D1Database,
  groupId: string,
): Promise<ArchiveMediaRow[]> {
  const { results } = await db
    .prepare(`${ARCHIVE_SELECT} WHERE group_id = ? ORDER BY created_at DESC, id DESC`)
    .bind(groupId)
    .all<ArchiveMediaRow>()
  return results
}

/**
 * A bounded selection of a group's media (the `?ids=` archive variant).
 * `ids` is capped by the route at ARCHIVE_MAX_SELECTION_IDS so the generated
 * `IN (...)` stays inside D1's bound-parameter limit.
 */
export async function listGroupMediaByIds(
  db: D1Database,
  groupId: string,
  ids: string[],
): Promise<ArchiveMediaRow[]> {
  const placeholders = ids.map(() => '?').join(',')
  const { results } = await db
    .prepare(
      `${ARCHIVE_SELECT} WHERE group_id = ? AND id IN (${placeholders}) ORDER BY created_at DESC, id DESC`,
    )
    .bind(groupId, ...ids)
    .all<ArchiveMediaRow>()
  return results
}

// --- Admin (F2) -------------------------------------------------------------
//
// The admin surface reads the whole member/group list and mutates it. Deletes
// here are written as EXPLICIT multi-table batches rather than leaning on the
// schema's ON DELETE CASCADE: D1 does not reliably enforce foreign keys at
// runtime, so cascading the dependent rows ourselves is the only guarantee
// that removing a user/group leaves no dangling media or membership rows.

/** `users` row with the columns the admin list needs (adds `created_at`). */
export interface AdminUserRow {
  id: string
  email: string
  is_admin: number
  created_at: string
}

type KeyedStorageTable = 'media' | 'upload_sessions'
type R2KeyColumn = 'r2_key_original' | 'r2_key_display' | 'r2_key_thumb'

const KEYED_STORAGE_TABLES = ['media', 'upload_sessions'] as const
const R2_KEY_COLUMNS: readonly R2KeyColumn[] = ['r2_key_original', 'r2_key_display', 'r2_key_thumb']

/**
 * SQL fragments below interpolate only these module-local table/column constants,
 * never request data; the value bindings remain parameterized. D1 rejects large
 * compound SELECTs, so cascades use six small INSERT SELECT statements instead
 * of one UNION unpivot.
 */
const USER_DELETABLE_PREDICATE = `EXISTS (
  SELECT 1 FROM users u WHERE u.id = ?
  AND (u.is_admin = 0 OR (SELECT COUNT(*) FROM users WHERE is_admin = 1) > 1)
)`

function insertMemberCascadePurgeKeys(
  db: D1Database,
  id: string,
  table: KeyedStorageTable,
  column: R2KeyColumn,
) {
  return db
    .prepare(
      `INSERT OR IGNORE INTO r2_purge_tasks (r2_key, source)
       SELECT ${column}, 'member_cascade'
       FROM ${table}
       WHERE uploader_id = ? AND ${USER_DELETABLE_PREDICATE}`,
    )
    .bind(id, id)
}

function insertGroupCascadePurgeKeys(
  db: D1Database,
  id: string,
  table: KeyedStorageTable,
  column: R2KeyColumn,
) {
  return db
    .prepare(
      `INSERT OR IGNORE INTO r2_purge_tasks (r2_key, source)
       SELECT ${column}, 'group_cascade'
       FROM ${table}
       WHERE group_id = ?`,
    )
    .bind(id)
}

export async function listAllUsers(db: D1Database): Promise<AdminUserRow[]> {
  const { results } = await db
    .prepare('SELECT id, email, is_admin, created_at FROM users ORDER BY created_at, email')
    .all<AdminUserRow>()
  return results
}

export async function listAllGroups(db: D1Database): Promise<Group[]> {
  const { results } = await db.prepare('SELECT id, name FROM groups ORDER BY name').all<Group>()
  return results
}

export async function listAllMemberships(
  db: D1Database,
): Promise<{ user_id: string; group_id: string }[]> {
  const { results } = await db
    .prepare('SELECT user_id, group_id FROM memberships')
    .all<{ user_id: string; group_id: string }>()
  return results
}

/** media counts keyed by group id (groups absent from the map have zero). */
export async function mediaCountsByGroup(db: D1Database): Promise<Map<string, number>> {
  const { results } = await db
    .prepare('SELECT group_id, COUNT(*) AS c FROM media GROUP BY group_id')
    .all<{ group_id: string; c: number }>()
  return new Map(results.map((r) => [r.group_id, r.c]))
}

/** media counts keyed by uploader id. */
export async function mediaCountsByUploader(db: D1Database): Promise<Map<string, number>> {
  const { results } = await db
    .prepare('SELECT uploader_id, COUNT(*) AS c FROM media GROUP BY uploader_id')
    .all<{ uploader_id: string; c: number }>()
  return new Map(results.map((r) => [r.uploader_id, r.c]))
}

/**
 * Demote a member to non-admin, but never the last admin. The count re-check
 * lives *inside* the UPDATE's WHERE so the read and the write can't interleave
 * with a concurrent demote/delete (D1 serializes a single statement); a separate
 * `SELECT COUNT` then `UPDATE` would let two simultaneous demotes both pass and
 * reach zero admins. Returns false (nothing changed) only when the target is the
 * sole remaining admin — demoting an already-non-admin member is a no-op success.
 */
export async function demoteAdminIfNotLast(db: D1Database, id: string): Promise<boolean> {
  const res = await db
    .prepare(
      `UPDATE users SET is_admin = 0
       WHERE id = ? AND (is_admin = 0 OR (SELECT COUNT(*) FROM users WHERE is_admin = 1) > 1)`,
    )
    .bind(id)
    .run()
  return (res.meta.changes ?? 0) > 0
}

/** Media uploaded by one member — for the AdminUser response after a mutation. */
export async function countMediaByUploader(db: D1Database, userId: string): Promise<number> {
  const row = await db
    .prepare('SELECT COUNT(*) AS c FROM media WHERE uploader_id = ?')
    .bind(userId)
    .first<{ c: number }>()
  return row?.c ?? 0
}

/** Members assigned to one group — for the AdminGroup response after a mutation. */
export async function countGroupMembers(db: D1Database, groupId: string): Promise<number> {
  const row = await db
    .prepare('SELECT COUNT(*) AS c FROM memberships WHERE group_id = ?')
    .bind(groupId)
    .first<{ c: number }>()
  return row?.c ?? 0
}

/** Media in one group — for the AdminGroup response after a mutation. */
export async function countGroupMedia(db: D1Database, groupId: string): Promise<number> {
  const row = await db
    .prepare('SELECT COUNT(*) AS c FROM media WHERE group_id = ?')
    .bind(groupId)
    .first<{ c: number }>()
  return row?.c ?? 0
}

export async function getUserById(db: D1Database, id: string): Promise<AdminUserRow | null> {
  return db
    .prepare('SELECT id, email, is_admin, created_at FROM users WHERE id = ?')
    .bind(id)
    .first<AdminUserRow>()
}

export async function createUser(
  db: D1Database,
  p: { id: string; email: string; isAdmin: boolean },
): Promise<void> {
  // Defensive canonicalization at the persistence seam too, so future callers
  // can't bypass the invite contract's lowercase transform.
  await db
    .prepare('INSERT INTO users (id, email, is_admin) VALUES (?, ?, ?)')
    .bind(p.id, p.email.trim().toLowerCase(), p.isAdmin ? 1 : 0)
    .run()
}

export async function setUserAdmin(db: D1Database, id: string, isAdmin: boolean): Promise<void> {
  await db
    .prepare('UPDATE users SET is_admin = ? WHERE id = ?')
    .bind(isAdmin ? 1 : 0, id)
    .run()
}

/**
 * Remove a member and everything that hangs off them — their finalized media,
 * pending upload sessions, and memberships — but never the last admin. The
 * whole cascade is one D1 batch. Before any rows disappear, the batch copies
 * the media/session keys present *inside that same transaction* into durable
 * purge tasks; a pre-transaction key snapshot could miss a finalize that won
 * the race and committed just before the cascade. Child rows are deleted
 * before the user row so an enforced FK cascade can't remove them before their
 * keys are copied, while the user delete itself keeps the atomic last-admin
 * predicate. Returns false when the target is the sole remaining admin.
 */
export async function deleteUserIfNotLastAdmin(db: D1Database, id: string): Promise<boolean> {
  const keyCopies = KEYED_STORAGE_TABLES.flatMap((table) =>
    R2_KEY_COLUMNS.map((column) => insertMemberCascadePurgeKeys(db, id, table, column)),
  )
  const results = await db.batch([
    ...keyCopies,
    db
      .prepare(`DELETE FROM media WHERE uploader_id = ? AND ${USER_DELETABLE_PREDICATE}`)
      .bind(id, id),
    db
      .prepare(`DELETE FROM upload_sessions WHERE uploader_id = ? AND ${USER_DELETABLE_PREDICATE}`)
      .bind(id, id),
    db
      .prepare(`DELETE FROM memberships WHERE user_id = ? AND ${USER_DELETABLE_PREDICATE}`)
      .bind(id, id),
    db
      .prepare(
        `DELETE FROM users
         WHERE id = ? AND (is_admin = 0 OR (SELECT COUNT(*) FROM users WHERE is_admin = 1) > 1)`,
      )
      .bind(id),
  ])
  return (results[9]?.meta.changes ?? 0) > 0
}

export async function getGroupById(db: D1Database, id: string): Promise<Group | null> {
  return db.prepare('SELECT id, name FROM groups WHERE id = ?').bind(id).first<Group>()
}

export async function createGroup(db: D1Database, p: { id: string; name: string }): Promise<void> {
  await db.prepare('INSERT INTO groups (id, name) VALUES (?, ?)').bind(p.id, p.name).run()
}

export async function renameGroup(db: D1Database, id: string, name: string): Promise<void> {
  await db.prepare('UPDATE groups SET name = ? WHERE id = ?').bind(name, id).run()
}

/**
 * Delete a group and everything scoped to it — finalized media, pending upload
 * sessions, and memberships — atomically. As with member removal, keys are
 * copied into purge tasks inside the same transaction that deletes their rows,
 * so a racing finalize cannot slip between a snapshot and the cascade. Child
 * rows go before the group row so an enforced FK cascade can't beat the copy.
 */
export async function deleteGroupCascade(db: D1Database, id: string): Promise<void> {
  const keyCopies = KEYED_STORAGE_TABLES.flatMap((table) =>
    R2_KEY_COLUMNS.map((column) => insertGroupCascadePurgeKeys(db, id, table, column)),
  )
  await db.batch([
    ...keyCopies,
    db.prepare('DELETE FROM media WHERE group_id = ?').bind(id),
    db.prepare('DELETE FROM upload_sessions WHERE group_id = ?').bind(id),
    db.prepare('DELETE FROM memberships WHERE group_id = ?').bind(id),
    db.prepare('DELETE FROM groups WHERE id = ?').bind(id),
  ])
}

/** Idempotent: assigning an already-assigned member is a no-op. */
export async function addMembership(
  db: D1Database,
  userId: string,
  groupId: string,
): Promise<void> {
  await db
    .prepare('INSERT OR IGNORE INTO memberships (user_id, group_id) VALUES (?, ?)')
    .bind(userId, groupId)
    .run()
}

export async function removeMembership(
  db: D1Database,
  userId: string,
  groupId: string,
): Promise<void> {
  await db
    .prepare('DELETE FROM memberships WHERE user_id = ? AND group_id = ?')
    .bind(userId, groupId)
    .run()
}
