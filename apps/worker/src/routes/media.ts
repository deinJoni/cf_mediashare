import { Hono } from 'hono'
import {
  CreateMediaRequestSchema,
  DERIVED_CONTENT_TYPE,
  LIST_DEFAULT_LIMIT,
  ListMediaQuerySchema,
  SizeTierSchema,
  UpdateMediaRequestSchema,
} from '@cf-mediashare/shared'
import type { ListMediaResponse, OkResponse, User } from '@cf-mediashare/shared'
import type { AppBindings } from '../env.js'
import { maxUploadBytes } from '../lib/config.js'
import { decodeCursor, encodeCursor } from '../lib/cursor.js'
import {
  deleteMediaAndEnqueuePurge,
  finalizeMediaSession,
  getMediaById,
  getUploadSessionById,
  isMember,
  listGroupMedia,
  reapUploadSession,
  rowToMedia,
  updateMediaCaption,
} from '../lib/db.js'
import type { MediaRow } from '../lib/db.js'
import { apiError, zodMessage } from '../lib/errors.js'
import {
  evaluatePreconditions,
  hasPreconditionHeaders,
  ifRangeSatisfied,
} from '../lib/conditional.js'
import type { ValidatorState } from '../lib/conditional.js'
import { attachmentDisposition, resolveRange } from '../lib/http.js'
import { purgeQueuedKeys } from '../lib/reconcile.js'
import { kindMatchesContentType } from '../lib/validate.js'

/**
 * F7 permission gate shared by PATCH and DELETE: admins (operators) manage any
 * item; uploaders manage their own, provided they are still members of the
 * item's group. Everyone else — including other group members — gets 403.
 */
async function canManage(db: D1Database, user: User, row: MediaRow): Promise<boolean> {
  if (user.isAdmin) return true
  if (user.id !== row.uploader_id) return false
  return isMember(db, user.id, row.group_id)
}

export const mediaRoutes = new Hono<AppBindings>()
  /**
   * `POST /api/media` (F3 finalize) — after all three PUTs succeed. The pending
   * session supplies the keys (never the client), all object heads are validated,
   * and the media row/session retirement commit atomically, so the gallery can't
   * reference missing bytes and a reconciler can't purge a winning finalize.
   */
  .post('/media', async (c) => {
    const raw: unknown = await c.req.json().catch(() => undefined)
    const parsed = CreateMediaRequestSchema.safeParse(raw)
    if (!parsed.success) {
      return c.json(apiError('bad_request', zodMessage(parsed.error)), 400)
    }
    const body = parsed.data

    const user = c.get('user')
    if (!(await isMember(c.env.DB, user.id, body.groupId))) {
      return c.json(apiError('forbidden'), 403)
    }
    if (!kindMatchesContentType(body.kind, body.originalContentType)) {
      return c.json(
        apiError(
          'bad_request',
          `Content type ${body.originalContentType} does not match kind ${body.kind}`,
        ),
        400,
      )
    }

    // Idempotent retry: if the client's first finalize succeeded but the
    // response was lost, the retry must return the row, not a dead-end 409.
    const already = await getMediaById(c.env.DB, body.mediaId)
    if (already) {
      if (already.uploader_id === user.id) return c.json(rowToMedia(already))
      return c.json(apiError('conflict', 'Media id already finalized'), 409)
    }

    // Finalize is bound to the pending session created at presign. This makes
    // stale/unknown ids explicit instead of treating any well-formed UUID as a
    // writable media allocation, and it lets the worker compare the finalize
    // fields with the original allocation rather than trusting the client.
    const session = await getUploadSessionById(c.env.DB, body.mediaId)
    if (!session) {
      return c.json(
        apiError('upload_session_not_found', 'Upload session not found or already reconciled'),
        404,
      )
    }
    if (session.uploader_id !== user.id) {
      return c.json(apiError('conflict', 'Upload session belongs to another member'), 409)
    }
    if (
      session.group_id !== body.groupId ||
      session.kind !== body.kind ||
      session.original_ext !== body.originalExt ||
      session.original_content_type !== body.originalContentType
    ) {
      return c.json(
        apiError('upload_session_mismatch', 'Finalize fields do not match the presigned upload'),
        400,
      )
    }

    const keys = {
      original: session.r2_key_original,
      display: session.r2_key_display,
      thumb: session.r2_key_thumb,
    }
    const [original, display, thumb] = await Promise.all([
      c.env.MEDIA_BUCKET.head(keys.original),
      c.env.MEDIA_BUCKET.head(keys.display),
      c.env.MEDIA_BUCKET.head(keys.thumb),
    ])
    if (!original || !display || !thumb) {
      return c.json(apiError('upload_incomplete', 'Not all objects were uploaded'), 400)
    }

    // Presign checks the *claimed* size; this checks what actually landed in
    // R2 — the only enforcement point on the direct-to-R2 path. An oversized
    // original can never satisfy this session (the exact-size check below
    // would fail too), so retire the session immediately instead of leaving
    // certain garbage for the daily sweep.
    const maxBytes = maxUploadBytes(c.env)
    if (original.size > maxBytes) {
      if (await reapUploadSession(c.env.DB, session, 'invalid_finalize')) {
        await purgeQueuedKeys(c.env.DB, c.env.MEDIA_BUCKET, [
          keys.original,
          keys.display,
          keys.thumb,
        ])
      }
      return c.json(
        apiError('payload_too_large', `Original exceeds the ${maxBytes} byte limit`),
        413,
      )
    }

    if (original.size !== session.claimed_size_bytes) {
      return c.json(
        apiError(
          'upload_size_mismatch',
          `Original is ${original.size} bytes but presign claimed ${session.claimed_size_bytes}`,
        ),
        400,
      )
    }

    if (original.httpMetadata?.contentType !== session.original_content_type) {
      return c.json(
        apiError('upload_invalid', 'Original object content type does not match the session'),
        400,
      )
    }
    if (
      display.size === 0 ||
      thumb.size === 0 ||
      display.size > maxBytes ||
      thumb.size > maxBytes ||
      display.httpMetadata?.contentType !== DERIVED_CONTENT_TYPE ||
      thumb.httpMetadata?.contentType !== DERIVED_CONTENT_TYPE
    ) {
      return c.json(
        apiError(
          'upload_invalid',
          'Display and thumb objects must be non-empty JPEG derivatives within the upload limit',
        ),
        400,
      )
    }

    let inserted = false
    try {
      inserted = await finalizeMediaSession(c.env.DB, {
        id: body.mediaId,
        groupId: session.group_id,
        uploaderId: user.id,
        kind: session.kind,
        keys,
        width: body.width,
        height: body.height,
        duration: body.duration,
        caption: body.caption ?? null,
        fileName: body.fileName,
        contentType: session.original_content_type,
        // What actually landed in R2, now known to match the presign claim.
        sizeBytes: original.size,
      })
    } catch (err) {
      if (!(err instanceof Error && err.message.includes('UNIQUE'))) throw err
    }

    if (!inserted) {
      // Either a concurrent retry won, or a reconciler/cascade deleted the
      // session between validation and the atomic finalize batch.
      const winner = await getMediaById(c.env.DB, body.mediaId)
      if (winner && winner.uploader_id === user.id) return c.json(rowToMedia(winner))
      if (winner) return c.json(apiError('conflict', 'Media id already finalized'), 409)
      return c.json(
        apiError('upload_session_not_found', 'Upload session expired or was reconciled'),
        404,
      )
    }

    // Read back for the server-assigned created_at (column DEFAULT).
    const row = await getMediaById(c.env.DB, body.mediaId)
    if (!row) {
      throw new Error('media row missing immediately after insert')
    }
    return c.json(rowToMedia(row))
  })
  /**
   * `GET /api/groups/:groupId/media` (F4) — group gallery, newest first,
   * keyset-paginated. Membership first: a nonexistent group answers the same
   * 403 as a real one you're not in, so group ids can't be probed.
   */
  .get('/groups/:groupId/media', async (c) => {
    const groupId = c.req.param('groupId')
    const user = c.get('user')
    if (!(await isMember(c.env.DB, user.id, groupId))) {
      return c.json(apiError('forbidden'), 403)
    }

    const parsed = ListMediaQuerySchema.safeParse({
      limit: c.req.query('limit'),
      cursor: c.req.query('cursor'),
    })
    if (!parsed.success) {
      return c.json(apiError('bad_request', zodMessage(parsed.error)), 400)
    }
    const limit = parsed.data.limit ?? LIST_DEFAULT_LIMIT

    let cursor = null
    if (parsed.data.cursor !== undefined) {
      cursor = decodeCursor(parsed.data.cursor)
      if (!cursor) {
        return c.json(apiError('bad_request', 'Malformed cursor'), 400)
      }
    }

    const rows = await listGroupMedia(c.env.DB, groupId, limit + 1, cursor)
    const page = rows.slice(0, limit)
    const last = page[page.length - 1]
    const body: ListMediaResponse = {
      items: page.map(rowToMedia),
      nextCursor: rows.length > limit && last ? encodeCursor(last.created_at, last.id) : null,
    }
    return c.json(body)
  })
  /**
   * `GET /api/media/:id/download` (F6) — the original as an attachment.
   * Registered before `:tier` so "download" is never parsed as a tier.
   */
  .get('/media/:id/download', async (c) => {
    const row = await getMediaById(c.env.DB, c.req.param('id'))
    if (!row) {
      return c.json(apiError('not_found'), 404)
    }
    const user = c.get('user')
    if (!(await isMember(c.env.DB, user.id, row.group_id))) {
      return c.json(apiError('forbidden'), 403)
    }

    const object = await c.env.MEDIA_BUCKET.get(row.r2_key_original)
    if (!object) {
      return c.json(apiError('not_found', 'Object missing from storage'), 404)
    }

    return new Response(object.body, {
      headers: {
        'content-type': row.content_type,
        'content-length': String(object.size),
        etag: object.httpEtag,
        'content-disposition': attachmentDisposition(row.file_name),
        'cache-control': 'private, max-age=3600',
      },
    })
  })
  /**
   * `GET /api/media/:id/:tier` (F5) — THE serve path. Auth → media row →
   * membership on its group (cross-group access is a 403 per the PRD), then
   * stream from R2 with full Range/conditional support so videos can seek
   * without downloading the whole file.
   *
   * Caching posture (threat model in DEPLOY.md → "Security model"): every
   * tier is `private` — media is member-confidential, and `public` would
   * invite shared caches to serve a copied tier URL to anyone behind them,
   * bypassing both Access and the membership gate. Browser caching is
   * deliberately unaffected: the viewer's own browser is already trusted
   * with the bytes. Derivatives are immutable per media id, so they cache
   * for a year.
   *
   * Conditional requests are evaluated in the Worker (lib/conditional.ts)
   * rather than delegated to R2's `onlyIf`, because onlyIf flattens every
   * failure into one bodiless object — indistinguishable 304-vs-412 — and
   * knows nothing of If-Range.
   */
  .get('/media/:id/:tier', async (c) => {
    const tierParse = SizeTierSchema.safeParse(c.req.param('tier'))
    if (!tierParse.success) {
      return c.json(apiError('not_found'), 404)
    }
    const tier = tierParse.data

    const row = await getMediaById(c.env.DB, c.req.param('id'))
    if (!row) {
      return c.json(apiError('not_found'), 404)
    }
    const user = c.get('user')
    if (!(await isMember(c.env.DB, user.id, row.group_id))) {
      return c.json(apiError('forbidden'), 403)
    }

    const key =
      tier === 'original'
        ? row.r2_key_original
        : tier === 'display'
          ? row.r2_key_display
          : row.r2_key_thumb
    const contentType = tier === 'original' ? row.content_type : DERIVED_CONTENT_TYPE
    const cacheControl =
      tier === 'original' ? 'private, max-age=3600' : 'private, max-age=31536000, immutable'

    const reqHeaders = c.req.raw.headers
    const hasRange = reqHeaders.has('range')
    const hasPreconditions = hasPreconditionHeaders(reqHeaders)

    // Edge cache, derivatives only, plain whole-object GETs only. The cache
    // key is the bare URL with no auth headers — safe because every requester
    // has already passed Access + membership checks above, so a cache hit can
    // only be served to someone independently authorized for this exact
    // object. Conditional/range requests bypass it so they get correct RFC
    // evaluation (a cached 200 is the wrong answer to a revalidation).
    const cacheable = tier !== 'original' && !hasRange && !hasPreconditions
    const cacheKey = new Request(c.req.url)
    if (cacheable) {
      const hit = await caches.default.match(cacheKey)
      if (hit) {
        // The stored copy carries edge-cache retention directives the Cache
        // API will accept (it refuses `private`); clients always see the
        // private policy, re-wrapped here and identical on hits and misses.
        const hitHeaders = new Headers(hit.headers)
        hitHeaders.set('cache-control', cacheControl)
        return new Response(hit.body, { status: hit.status, headers: hitHeaders })
      }
    }

    // Requests with preconditions (or If-Range on a Range) head() first:
    // validators come from object metadata, and a failed precondition must
    // not pull the body out of R2. Plain GETs — the hot path, video range
    // streaming included — go straight to get() in one round trip.
    let honorRange = hasRange
    const headFirst = hasPreconditions || (hasRange && reqHeaders.has('if-range'))
    if (headFirst) {
      const head = await c.env.MEDIA_BUCKET.head(key)
      if (!head) {
        return c.json(apiError('not_found', 'Object missing from storage'), 404)
      }
      const validators: ValidatorState = {
        etag: head.httpEtag,
        lastModifiedSeconds: Math.floor(head.uploaded.getTime() / 1000),
      }
      const outcome = evaluatePreconditions(reqHeaders, validators)
      const validatorHeaders = {
        etag: head.httpEtag,
        'last-modified': head.uploaded.toUTCString(),
        'accept-ranges': 'bytes',
        'cache-control': cacheControl,
      }
      if (outcome === 'not_modified') {
        return new Response(null, { status: 304, headers: validatorHeaders })
      }
      if (outcome === 'precondition_failed') {
        return c.json(apiError('precondition_failed'), 412, validatorHeaders)
      }
      // If-Range failure is not an error: the Range is ignored and the full
      // representation sent instead (RFC 9110 §13.1.5).
      honorRange = hasRange && ifRangeSatisfied(reqHeaders, validators)
    }

    // Only hand R2 the Range when the request actually carries one (and
    // If-Range permits): R2/miniflare report an `object.range` for any get()
    // that was *offered* range headers, which would turn plain GETs into 206s.
    let object: R2ObjectBody | null
    try {
      object = await c.env.MEDIA_BUCKET.get(key, {
        ...(honorRange ? { range: reqHeaders } : {}),
      })
    } catch {
      // R2 throws on unsatisfiable Range headers.
      return c.json(apiError('range_not_satisfiable'), 416)
    }
    if (!object) {
      return c.json(apiError('not_found', 'Object missing from storage'), 404)
    }

    const headers = new Headers({
      etag: object.httpEtag,
      'last-modified': object.uploaded.toUTCString(),
      'accept-ranges': 'bytes',
      'content-type': contentType,
      'cache-control': cacheControl,
    })

    let status = 200
    if (honorRange && object.range) {
      const { offset, length } = resolveRange(object.range, object.size)
      // Production R2 throws on unsatisfiable ranges (caught above → 416), but
      // local R2 silently clamps them to the full object — detect that by
      // comparing the requested first byte against the object size.
      const firstByte = /^bytes=(\d+)-/.exec(reqHeaders.get('range') ?? '')
      const unsatisfiable =
        length <= 0 ||
        offset < 0 ||
        offset >= object.size ||
        (firstByte !== null && Number(firstByte[1]) >= object.size)
      if (unsatisfiable) {
        return c.json(apiError('range_not_satisfiable'), 416, {
          'content-range': `bytes */${object.size}`,
        })
      }
      headers.set('content-range', `bytes ${offset}-${offset + length - 1}/${object.size}`)
      headers.set('content-length', String(length))
      status = 206
    } else {
      headers.set('content-length', String(object.size))
    }

    const response = new Response(object.body, { status, headers })
    if (cacheable && status === 200) {
      // The Cache API refuses to store `private` responses — strip the
      // client-facing policy off the stored copy. The re-wrap on the hit path
      // above restores it, so downstreams only ever see `private`.
      const storeHeaders = new Headers(headers)
      storeHeaders.set('cache-control', 'public, max-age=31536000, immutable')
      const storeCopy = new Response(response.clone().body, { status, headers: storeHeaders })
      c.executionCtx.waitUntil(caches.default.put(cacheKey, storeCopy))
    }
    return response
  })
  /** `PATCH /api/media/:id` (F7) — caption edit, uploader or admin only. */
  .patch('/media/:id', async (c) => {
    const raw: unknown = await c.req.json().catch(() => undefined)
    const parsed = UpdateMediaRequestSchema.safeParse(raw)
    if (!parsed.success) {
      return c.json(apiError('bad_request', zodMessage(parsed.error)), 400)
    }

    const row = await getMediaById(c.env.DB, c.req.param('id'))
    if (!row) {
      return c.json(apiError('not_found'), 404)
    }
    if (!(await canManage(c.env.DB, c.get('user'), row))) {
      return c.json(apiError('forbidden'), 403)
    }

    await updateMediaCaption(c.env.DB, row.id, parsed.data.caption)
    // Caption is the only mutable field, so the loaded row + new caption *is*
    // the post-update state — no second read needed.
    return c.json(rowToMedia({ ...row, caption: parsed.data.caption }))
  })
  /** `DELETE /api/media/:id` (F7) — remove all three R2 objects and the row. */
  .delete('/media/:id', async (c) => {
    const row = await getMediaById(c.env.DB, c.req.param('id'))
    if (!row) {
      return c.json(apiError('not_found'), 404)
    }
    if (!(await canManage(c.env.DB, c.get('user'), row))) {
      return c.json(apiError('forbidden'), 403)
    }

    // D1 is authoritative here too: atomically swap the row for durable purge
    // tasks, then perform the best-effort blob delete. If R2 fails, the tasks
    // remain visible to the reconciler instead of forcing either a dangling
    // row (D1-first without a queue) or an invisible orphan (failed R2-first
    // delete after some keys were already gone).
    const keys = {
      original: row.r2_key_original,
      display: row.r2_key_display,
      thumb: row.r2_key_thumb,
    }
    await deleteMediaAndEnqueuePurge(c.env.DB, row.id, keys)
    await purgeQueuedKeys(c.env.DB, c.env.MEDIA_BUCKET, [keys.original, keys.display, keys.thumb])

    const body: OkResponse = { ok: true }
    return c.json(body)
  })
