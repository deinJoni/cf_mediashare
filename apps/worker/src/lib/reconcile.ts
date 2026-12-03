/**
 * Storage reconciliation (issue #13).
 *
 * D1 is the authoritative consistency boundary. Metadata deletes first write
 * durable `r2_purge_tasks` rows in the same D1 batch, then R2 deletion is a
 * best-effort consequence of those tasks. That ordering cannot produce a
 * dangling media row; the failure mode is an orphaned blob, which is safe,
 * invisible to members, and retryable here.
 */
import type { ReconcileReport } from '@cf-mediashare/shared'
import {
  countPurgeTasks,
  deletePurgeTasks,
  enqueuePurgeTasks,
  isStorageKeyReferenced,
  listExpiredUploadSessions,
  listPurgeTasks,
  listReferencedStorageKeys,
  markPurgeTasksFailed,
  reapUploadSession,
} from './db.js'
import { ARCHIVE_PLAN_PREFIX, cleanupExpiredArchivePlans } from './archive-plans.js'
import { deleteR2Objects } from './r2.js'

/**
 * Presign URLs expire after one hour, but a large original may still be
 * trickling through a restarted/slow client flow. Twenty-four hours makes the
 * cleanup boundary unambiguous without racing realistic uploads.
 */
export const UPLOAD_SESSION_TTL_MS = 24 * 60 * 60 * 1000
/** Bounded work per run so a pathological deployment degrades into repeated runs. */
export const RECONCILE_SESSION_BATCH_LIMIT = 100
export const RECONCILE_PURGE_TASK_BATCH_LIMIT = 1000
/** Smaller than R2's 1000-key bulk-delete cap and D1's 100-bind limit margin. */
const PURGE_TASK_WORK_CHUNK = 50

interface StorageEnv {
  DB: D1Database
  MEDIA_BUCKET: R2Bucket
}

export interface PurgeTaskProcessResult {
  attempted: number
  purged: number
  failed: number
  remaining: number
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

/**
 * Attempt the R2 deletion for keys already represented by purge tasks. This
 * function never throws for an R2/delete bookkeeping failure: failed keys are
 * marked and left in D1 for a later reconcile run. It returns whether the R2
 * delete call itself succeeded.
 */
export async function purgeQueuedKeys(
  db: D1Database,
  bucket: R2Bucket,
  keys: string[],
): Promise<boolean> {
  const unique = [...new Set(keys)]
  if (unique.length === 0) return true

  try {
    await deleteR2Objects(bucket, unique)
  } catch (err) {
    const message = errorMessage(err)
    console.error('R2 purge failed; leaving durable purge tasks queued', err)
    try {
      await markPurgeTasksFailed(db, unique, message)
    } catch (markErr) {
      console.error('Could not record R2 purge failure', markErr)
    }
    return false
  }

  try {
    await deletePurgeTasks(db, unique)
  } catch (err) {
    // The blobs are already gone. Keeping the tasks is harmless because R2
    // deletion is idempotent and the next run will clear the bookkeeping.
    console.error('R2 purge succeeded but purge-task cleanup failed', err)
  }
  return true
}

/** Process the durable purge queue in small chunks, continuing after a bad chunk. */
export async function processPurgeTasks(
  db: D1Database,
  bucket: R2Bucket,
  limit = RECONCILE_PURGE_TASK_BATCH_LIMIT,
): Promise<PurgeTaskProcessResult> {
  const tasks = await listPurgeTasks(db, limit)
  let purged = 0
  let failed = 0

  for (const chunk of chunks(
    tasks.map((task) => task.r2_key),
    PURGE_TASK_WORK_CHUNK,
  )) {
    const ok = await purgeQueuedKeys(db, bucket, chunk)
    if (ok) purged += chunk.length
    else failed += chunk.length
  }

  return {
    attempted: tasks.length,
    purged,
    failed,
    remaining: await countPurgeTasks(db),
  }
}

interface OrphanScanResult {
  scanned: number
  queued: number
}

/**
 * Scan the whole bucket and enqueue objects unknown to media rows, upload
 * sessions, and existing purge tasks. The initial key set is only a filter;
 * every candidate is re-checked against D1 immediately before enqueueing. That
 * re-check is race-safe because of the upload ordering invariant: a session row
 * is inserted before its upload URLs can be used, so once bytes exist there is
 * no legitimate path that can create their backing row afterwards.
 *
 * The `_archive-plans/` prefix is excluded: those objects are self-managing
 * download snapshots whose expiry is encoded in their keys. Purging them here
 * would kill in-progress multi-part downloads long before their documented
 * TTL; expired ones are reclaimed by cleanupExpiredArchivePlans instead.
 *
 * Cost caveat: this is O(number of R2 objects) on every run. That is deliberate
 * for this project's small trusted-group deployments, where correctness and
 * operation without a second datastore matter more than scan cost. Very large
 * buckets should lower the cadence or shard this scan by group prefix.
 */
async function scanOrphanedObjects(db: D1Database, bucket: R2Bucket): Promise<OrphanScanResult> {
  const referenced = await listReferencedStorageKeys(db)
  const candidates: string[] = []
  let scanned = 0
  let cursor: string | undefined

  for (;;) {
    const page = await bucket.list({ limit: 1000, ...(cursor ? { cursor } : {}) })
    scanned += page.objects.length
    for (const object of page.objects) {
      if (object.key.startsWith(ARCHIVE_PLAN_PREFIX)) continue
      if (!referenced.has(object.key)) candidates.push(object.key)
    }
    if (!page.truncated) break
    cursor = page.cursor
  }

  const orphaned: string[] = []
  for (const key of candidates) {
    if (!(await isStorageKeyReferenced(db, key))) orphaned.push(key)
  }
  await enqueuePurgeTasks(db, orphaned, 'orphan_scan')
  return { scanned, queued: orphaned.length }
}

/**
 * One reconciliation pass: reap expired upload sessions, scan for orphaned R2
 * objects, then process the durable purge queue (including work enqueued by the
 * first two steps). Scheduled and admin-invoked runs share this exact path.
 */
export async function reconcileStorage(
  env: StorageEnv,
  now = new Date(),
): Promise<ReconcileReport> {
  const cutoff = new Date(now.getTime() - UPLOAD_SESSION_TTL_MS).toISOString()
  const expired = await listExpiredUploadSessions(env.DB, cutoff, RECONCILE_SESSION_BATCH_LIMIT)
  let reaped = 0
  for (const session of expired) {
    if (await reapUploadSession(env.DB, session)) reaped += 1
  }

  const orphanScan = await scanOrphanedObjects(env.DB, env.MEDIA_BUCKET)

  // Reclaim expired archive plans. Best-effort: a failure here must never
  // block the durability-critical purge-queue processing below, and expiry is
  // enforced again when a plan is read.
  try {
    await cleanupExpiredArchivePlans(env.MEDIA_BUCKET, now)
  } catch (err) {
    console.error('Expired archive-plan cleanup failed; retrying next reconcile run', err)
  }

  const purge = await processPurgeTasks(env.DB, env.MEDIA_BUCKET)

  return {
    startedAt: now.toISOString(),
    expiredUploadSessionsFound: expired.length,
    expiredUploadSessionsReaped: reaped,
    purgeTasksAttempted: purge.attempted,
    purgeTasksPurged: purge.purged,
    purgeTasksFailed: purge.failed,
    purgeTasksRemaining: purge.remaining,
    orphanObjectsScanned: orphanScan.scanned,
    orphanObjectsQueued: orphanScan.queued,
  }
}
