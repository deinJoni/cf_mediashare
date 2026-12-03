/**
 * Materialized archive plans (F6).
 *
 * `archive/info` snapshots the ordered media-id list needed for a whole-group
 * download into one small JSON object in the existing media R2 bucket. Part
 * requests rehydrate only those immutable ids from D1 instead of re-scanning
 * the live media table, so concurrent uploads cannot shift newest-first
 * partition boundaries between parts. Rows deleted after planning are skipped
 * in place (never replaced by a neighboring item), which both honors delete
 * intent and keeps boundaries stable. Storing ids rather than row metadata is
 * deliberate: media names/keys are immutable after finalize, and the plan does
 * not become a day-long metadata residue after those rows are deleted.
 *
 * R2 storage avoids a D1 schema migration and the objects are self-describing.
 * Expiry is encoded in the key's fixed-width prefix as well as the JSON body,
 * which lets best-effort cleanup delete expired plans oldest-first without an
 * operator-run job.
 */
import { ARCHIVE_PLAN_TTL_SECONDS, partitionArchive, zipPlannedSize } from '@cf-mediashare/shared'
import type { ArchivePart } from '@cf-mediashare/shared'
import type { ArchiveMediaRow } from './db.js'

export const ARCHIVE_PLAN_PREFIX = '_archive-plans/'
const PLAN_EXPIRY_KEY_WIDTH = 16
const PLAN_EXPIRY_KEY_RE =
  /^(\d{16})-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/i
const CLEANUP_BATCH_SIZE = 100

/** Public part metadata plus the immutable item slice bounds used internally. */
export interface StoredArchivePlanPart extends ArchivePart {
  /** Inclusive start index in the plan's `itemIds` array. */
  start: number
  /** Exclusive end index in the plan's `itemIds` array. */
  end: number
}

/** The versioned JSON document stored at `_archive-plans/<plan-id>.json`. */
export interface StoredArchivePlan {
  version: 1
  id: string
  groupId: string
  /** Plans are creator-bound as defense in depth even though members share group access. */
  userId: string
  createdAt: string
  expiresAt: string
  /** Media ids in newest-first `(created_at DESC, id DESC)` snapshot order. */
  itemIds: string[]
  parts: StoredArchivePlanPart[]
}

/** R2 key for a plan token. Tokens stay opaque to clients; this is worker-internal. */
export function archivePlanKey(planId: string): string {
  return `${ARCHIVE_PLAN_PREFIX}${planId}.json`
}

function archivePlanId(expiresAtMs: number): string {
  // Fixed-width expiry first: R2 list order is lexicographic, so expired plan
  // keys sort oldest-first and one small list page is useful cleanup work.
  return `${String(expiresAtMs).padStart(PLAN_EXPIRY_KEY_WIDTH, '0')}-${crypto.randomUUID()}`
}

function nonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
}

function objectRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function parseItemIds(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null
  if (value.some((id) => typeof id !== 'string' || id.length === 0)) return null
  return value as string[]
}

function parsePart(value: unknown): StoredArchivePlanPart | null {
  const part = objectRecord(value)
  if (part === null) return null
  if (
    !positiveInteger(part.part) ||
    !nonNegativeInteger(part.itemCount) ||
    !nonNegativeInteger(part.bytes) ||
    !nonNegativeInteger(part.zipBytes) ||
    !nonNegativeInteger(part.start) ||
    !nonNegativeInteger(part.end) ||
    part.end <= part.start ||
    part.end - part.start !== part.itemCount
  ) {
    return null
  }
  return {
    part: part.part,
    itemCount: part.itemCount,
    bytes: part.bytes,
    zipBytes: part.zipBytes,
    start: part.start,
    end: part.end,
  }
}

/**
 * Validate a stored plan document before trusting its slices. The object is
 * written only by this worker, but validating keeps a corrupted/incompatible
 * object from becoming a confusing out-of-bounds or type-coercion bug later.
 */
function parseStoredPlan(value: unknown): StoredArchivePlan | null {
  const plan = objectRecord(value)
  if (plan === null) return null
  if (
    plan.version !== 1 ||
    typeof plan.id !== 'string' ||
    plan.id.length === 0 ||
    typeof plan.groupId !== 'string' ||
    plan.groupId.length === 0 ||
    typeof plan.userId !== 'string' ||
    plan.userId.length === 0 ||
    typeof plan.createdAt !== 'string' ||
    Number.isNaN(Date.parse(plan.createdAt)) ||
    typeof plan.expiresAt !== 'string' ||
    Number.isNaN(Date.parse(plan.expiresAt)) ||
    !Array.isArray(plan.parts)
  ) {
    return null
  }

  const itemIds = parseItemIds(plan.itemIds)
  if (itemIds === null) return null
  const parts = plan.parts.map(parsePart)
  if (parts.some((part) => part === null)) return null

  // Part slices must cover the item-id list exactly once, in response order.
  // This is what makes a stored part index meaningful independent of any future
  // change to partitioning constants.
  let expectedStart = 0
  for (const [index, part] of parts.entries()) {
    if (part === null) return null
    if (part.part !== index + 1 || part.start !== expectedStart || part.end > itemIds.length) {
      return null
    }
    expectedStart = part.end
  }
  if (expectedStart !== itemIds.length) return null

  return {
    version: 1,
    id: plan.id,
    groupId: plan.groupId,
    userId: plan.userId,
    createdAt: plan.createdAt,
    expiresAt: plan.expiresAt,
    itemIds,
    parts: parts as StoredArchivePlanPart[],
  }
}

/**
 * Create and store an immutable plan for `rows` (already in archive order).
 * Slice bounds are materialized rather than recomputed at download time, so a
 * plan cannot drift even if archive-part constants change during a deploy.
 */
export async function createArchivePlan(
  bucket: R2Bucket,
  input: {
    groupId: string
    userId: string
    rows: ArchiveMediaRow[]
    now?: Date
  },
): Promise<StoredArchivePlan> {
  const now = input.now ?? new Date()
  const expiresAtMs = now.getTime() + ARCHIVE_PLAN_TTL_SECONDS * 1000
  const partitions = partitionArchive(input.rows, (row) => row.size_bytes)

  let start = 0
  const parts: StoredArchivePlanPart[] = partitions.map((rows, index) => {
    const end = start + rows.length
    const part: StoredArchivePlanPart = {
      part: index + 1,
      itemCount: rows.length,
      bytes: rows.reduce((sum, row) => sum + row.size_bytes, 0),
      zipBytes: zipPlannedSize(
        rows.map((row) => ({ name: row.file_name, sizeBytes: row.size_bytes })),
      ),
      start,
      end,
    }
    start = end
    return part
  })

  const id = archivePlanId(expiresAtMs)
  const plan: StoredArchivePlan = {
    version: 1,
    id,
    groupId: input.groupId,
    userId: input.userId,
    createdAt: now.toISOString(),
    expiresAt: new Date(expiresAtMs).toISOString(),
    itemIds: input.rows.map((row) => row.id),
    parts,
  }
  await bucket.put(archivePlanKey(id), JSON.stringify(plan), {
    httpMetadata: { contentType: 'application/json; charset=utf-8' },
  })
  return plan
}

/** Read and validate a stored plan; unknown, missing, or malformed ids all mean null. */
export async function readArchivePlan(
  bucket: R2Bucket,
  planId: string,
): Promise<StoredArchivePlan | null> {
  const object = await bucket.get(archivePlanKey(planId))
  if (object === null) return null
  try {
    const plan = parseStoredPlan(JSON.parse(await object.text()))
    return plan?.id === planId ? plan : null
  } catch {
    return null
  }
}

export function isArchivePlanExpired(plan: StoredArchivePlan, now = new Date()): boolean {
  return Date.parse(plan.expiresAt) <= now.getTime()
}

export async function deleteArchivePlan(bucket: R2Bucket, planId: string): Promise<void> {
  await bucket.delete(archivePlanKey(planId))
}

function expiryFromPlanKey(key: string): number | null {
  if (!key.startsWith(ARCHIVE_PLAN_PREFIX)) return null
  const match = PLAN_EXPIRY_KEY_RE.exec(key.slice(ARCHIVE_PLAN_PREFIX.length))
  if (match?.[1] === undefined) return null
  const expiryMs = Number(match[1])
  return Number.isSafeInteger(expiryMs) ? expiryMs : null
}

/**
 * Best-effort expired-plan cleanup. Keys sort by their fixed-width expiry
 * prefix, so the first page is the oldest-expiring work; plans are tiny, but
 * this keeps operator maintenance at zero without requiring a scheduled worker.
 * Cleanup is deliberately bounded to one page per trigger — correctness never
 * depends on it because expiry is also enforced when a plan is read.
 */
export async function cleanupExpiredArchivePlans(
  bucket: R2Bucket,
  now = new Date(),
): Promise<void> {
  const listed = await bucket.list({
    prefix: ARCHIVE_PLAN_PREFIX,
    limit: CLEANUP_BATCH_SIZE,
  })
  const expiredKeys: string[] = []
  for (const object of listed.objects) {
    const expiryMs = expiryFromPlanKey(object.key)
    if (expiryMs === null) continue
    if (expiryMs > now.getTime()) break
    expiredKeys.push(object.key)
  }
  if (expiredKeys.length > 0) await bucket.delete(expiredKeys)
}
