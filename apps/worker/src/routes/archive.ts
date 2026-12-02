import { Hono } from 'hono'
import {
  ARCHIVE_MAX_SELECTION_IDS,
  ARCHIVE_PART_MAX_BYTES,
  ARCHIVE_PLAN_EXPIRED_ERROR,
  ARCHIVE_PLAN_NOT_FOUND_ERROR,
  ARCHIVE_SELECTION_BYTE_LIMIT_ERROR,
  ARCHIVE_SELECTION_COUNT_LIMIT_ERROR,
  partitionArchive,
  zipPlannedSize,
  zipStore,
} from '@cf-mediashare/shared'
import type { ArchiveInfoResponse, ZipEntryInput } from '@cf-mediashare/shared'
import type { AppBindings } from '../env.js'
import {
  cleanupExpiredArchivePlans,
  createArchivePlan,
  deleteArchivePlan,
  isArchivePlanExpired,
  readArchivePlan,
} from '../lib/archive-plans.js'
import type { StoredArchivePlan } from '../lib/archive-plans.js'
import { getGroupById, isMember, listGroupMediaByIds, listGroupMediaForArchive } from '../lib/db.js'
import type { ArchiveMediaRow } from '../lib/db.js'
import { apiError } from '../lib/errors.js'
import { attachmentDisposition } from '../lib/http.js'
import { UUID_RE } from '../lib/validate.js'

/**
 * Public part metadata strips the internal item-slice offsets stored in the
 * materialized plan. The offsets are not secret, but they are not contract either.
 */
function publicPlanParts(plan: StoredArchivePlan): ArchiveInfoResponse['parts'] {
  return plan.parts.map(({ start: _start, end: _end, ...part }) => part)
}

/** 99 ids + the group id exactly fill D1's 100-bound-variable statement limit. */
const PLAN_REHYDRATE_ID_BATCH_SIZE = 99

/**
 * Rehydrate a planned id slice in snapshot order. Missing rows are skipped in
 * place: deletes never pull items across a part boundary, and media metadata
 * that affects the zip (name/size/key/timestamps) is immutable after finalize.
 */
async function listPlannedRows(
  db: D1Database,
  groupId: string,
  ids: string[],
): Promise<ArchiveMediaRow[]> {
  const rowsById = new Map<string, ArchiveMediaRow>()
  for (let start = 0; start < ids.length; start += PLAN_REHYDRATE_ID_BATCH_SIZE) {
    const rows = await listGroupMediaByIds(
      db,
      groupId,
      ids.slice(start, start + PLAN_REHYDRATE_ID_BATCH_SIZE),
    )
    for (const row of rows) rowsById.set(row.id, row)
  }
  const rows: ArchiveMediaRow[] = []
  for (const id of ids) {
    const row = rowsById.get(id)
    if (row !== undefined) rows.push(row)
  }
  return rows
}

/**
 * The streaming zip response shared by planned parts and `?ids=`. Objects are
 * fetched lazily as the archive drains — memory stays O(1). `size_bytes` is
 * trusted as the entry size: it was recorded from the R2 head at finalize and
 * the keys are immutable, so it can only diverge if the backing object was
 * purged after the plan/selection was admitted — in which case the stream
 * honestly fails and the user retries with a fresh plan or selection.
 */
function archiveResponse(rows: ArchiveMediaRow[], fileName: string, bucket: R2Bucket): Response {
  async function* entries(): AsyncIterable<ZipEntryInput> {
    for (const row of rows) {
      const object = await bucket.get(row.r2_key_original)
      if (!object) {
        throw new Error(`Object missing from storage mid-archive: ${row.id}`)
      }
      yield {
        name: row.file_name,
        sizeBytes: row.size_bytes,
        modifiedAt: new Date(row.created_at),
        body: object.body,
      }
    }
  }

  return new Response(zipStore(entries()), {
    headers: {
      'content-type': 'application/zip',
      'content-length': String(
        zipPlannedSize(rows.map((r) => ({ name: r.file_name, sizeBytes: r.size_bytes }))),
      ),
      'content-disposition': attachmentDisposition(fileName),
      // Every response is personalized by membership state — never cacheable.
      'cache-control': 'private, no-store',
    },
  })
}

/** Zip file names carry the group name for recognizability, ASCII-fallback'd. */
function archiveFileName(groupName: string, suffix: string): string {
  const base = groupName.trim().replace(/[/\\]/g, '-') || 'archive'
  return `${base}-${suffix}.zip`
}

export const archiveRoutes = new Hono<AppBindings>()
  /**
   * `GET /api/groups/:groupId/archive/info` (F6) — materialize the download-all
   * snapshot plan: total items/bytes plus the bounded parts the client offers
   * the member. The plan document lives in R2 so no schema migration or
   * cleanup job is needed; expiry is enforced on every read and expired keys
   * are pruned best-effort in the background. Same membership gate as the
   * gallery; a group you're not in answers 403 exactly like a nonexistent one.
   */
  .get('/groups/:groupId/archive/info', async (c) => {
    const groupId = c.req.param('groupId')
    const user = c.get('user')
    if (!(await isMember(c.env.DB, user.id, groupId))) {
      return c.json(apiError('forbidden'), 403)
    }

    const rows = await listGroupMediaForArchive(c.env.DB, groupId)
    const plan = await createArchivePlan(c.env.MEDIA_BUCKET, {
      groupId,
      userId: user.id,
      rows,
    })
    c.executionCtx.waitUntil(
      cleanupExpiredArchivePlans(c.env.MEDIA_BUCKET).catch((err: unknown) => {
        console.warn('archive plan cleanup failed', err)
      }),
    )

    const body: ArchiveInfoResponse = {
      planId: plan.id,
      expiresAt: plan.expiresAt,
      itemCount: rows.length,
      totalBytes: rows.reduce((sum, r) => sum + r.size_bytes, 0),
      parts: publicPlanParts(plan),
    }
    return c.json(body)
  })
  /**
   * `GET /api/groups/:groupId/archive` (F6) — the streaming zip itself.
   *   ?plan=P&part=N  whole-group download, part N of snapshot plan P (1-based)
   *   ?ids=a,b        bounded selection (count + byte budget), gallery order
   *
   * Bulk parts resolve only the immutable id list in the plan document, never
   * the ordering of the live media table. Rows deleted after planning are
   * skipped in place; if a delete is still mid-flight and the backing object
   * has already been purged, streaming fails honestly rather than emitting a
   * truncated but apparently complete zip.
   */
  .get('/groups/:groupId/archive', async (c) => {
    const groupId = c.req.param('groupId')
    const user = c.get('user')
    if (!(await isMember(c.env.DB, user.id, groupId))) {
      return c.json(apiError('forbidden'), 403)
    }

    const group = await getGroupById(c.env.DB, groupId)
    const groupName = group?.name ?? 'archive'

    const idsParam = c.req.query('ids')
    if (idsParam !== undefined) {
      const ids = idsParam.split(',').filter((s) => s.length > 0)
      if (ids.length === 0) {
        return c.json(apiError('bad_request', 'No media ids given'), 400)
      }
      if (ids.length > ARCHIVE_MAX_SELECTION_IDS) {
        return c.json(
          apiError(
            ARCHIVE_SELECTION_COUNT_LIMIT_ERROR,
            `Selections are capped at ${ARCHIVE_MAX_SELECTION_IDS} items`,
          ),
          400,
        )
      }
      if (ids.some((id) => !UUID_RE.test(id))) {
        return c.json(apiError('bad_request', 'Malformed media id'), 400)
      }
      // Rows not in this group simply don't come back — a member can't probe
      // other groups' media ids through which ones the archive contains.
      const rows = await listGroupMediaByIds(c.env.DB, groupId, ids)
      if (rows.length === 0) {
        return c.json(apiError('not_found'), 404)
      }
      // A selection is a single zip. Reusing the bounded-part partitioner gives
      // it the same byte budget as bulk parts while preserving the deliberate
      // exception for one indivisible oversized original.
      if (partitionArchive(rows, (r) => r.size_bytes).length > 1) {
        return c.json(
          apiError(
            ARCHIVE_SELECTION_BYTE_LIMIT_ERROR,
            `This selection does not fit in one archive byte budget (${ARCHIVE_PART_MAX_BYTES} bytes); split it into smaller selections`,
          ),
          400,
        )
      }
      return archiveResponse(rows, archiveFileName(groupName, 'selection'), c.env.MEDIA_BUCKET)
    }

    const planId = c.req.query('plan')
    if (planId === undefined || planId.length === 0) {
      return c.json(apiError('bad_request', 'plan is required'), 400)
    }

    const partRaw = c.req.query('part') ?? '1'
    const part = Number(partRaw)
    if (!Number.isInteger(part) || part < 1) {
      return c.json(apiError('bad_request', 'part must be a positive integer'), 400)
    }

    // Plan ids are opaque and unguessable, but authorization is still
    // deliberately re-checked on every use: the caller must currently be a
    // member of the plan's group and must be the member who created the plan.
    if (planId.length > 200) {
      return c.json(apiError(ARCHIVE_PLAN_NOT_FOUND_ERROR), 404)
    }
    const plan = await readArchivePlan(c.env.MEDIA_BUCKET, planId)
    if (plan === null || plan.groupId !== groupId || plan.userId !== user.id) {
      return c.json(apiError(ARCHIVE_PLAN_NOT_FOUND_ERROR), 404)
    }
    if (isArchivePlanExpired(plan)) {
      try {
        await deleteArchivePlan(c.env.MEDIA_BUCKET, planId)
      } catch (err) {
        console.warn('expired archive plan delete failed', err)
      }
      return c.json(
        apiError(ARCHIVE_PLAN_EXPIRED_ERROR, 'This archive plan has expired; plan again'),
        410,
      )
    }

    const partInfo = plan.parts[part - 1]
    if (!partInfo) {
      return c.json(apiError('not_found', `No part ${part}`), 404)
    }
    const plannedIds = plan.itemIds.slice(partInfo.start, partInfo.end)
    const items = await listPlannedRows(c.env.DB, groupId, plannedIds)
    return archiveResponse(
      items,
      archiveFileName(groupName, `part-${part}-of-${plan.parts.length}`),
      c.env.MEDIA_BUCKET,
    )
  })
