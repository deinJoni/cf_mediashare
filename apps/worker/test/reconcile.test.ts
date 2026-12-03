import {
  createExecutionContext,
  createScheduledController,
  waitOnExecutionContext,
} from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import {
  MediaSchema,
  PresignUploadResponseSchema,
  ReconcileReportSchema,
} from '@cf-mediashare/shared'
import type { CreateMediaRequest, PresignUploadResponse } from '@cf-mediashare/shared'
import { describe, expect, it, vi } from 'vitest'
import worker from '../src/index.js'
import type { Env as WorkerEnv } from '../src/env.js'
import { ArchiveInfoResponseSchema, groupArchiveInfoUrl } from '@cf-mediashare/shared'
import { archivePlanKey } from '../src/lib/archive-plans.js'
import { apiFetch } from './helpers.js'
import { enqueuePurgeTasks } from '../src/lib/db.js'
import { mediaKeys } from '../src/lib/keys.js'
import { processPurgeTasks } from '../src/lib/reconcile.js'
import {
  apiJson,
  expectApiError,
  GROUPS,
  putUploadTarget,
  seedMedia,
  USERS,
  useIntegrationFixture,
  validPresignRequest,
} from './helpers.js'

useIntegrationFixture()

function encode(value: string): Uint8Array {
  return new TextEncoder().encode(value)
}

async function createPresignForOriginal(
  original: Uint8Array,
  email: string = USERS.alice.email,
  groupId: string = GROUPS.alpha.id,
): Promise<PresignUploadResponse> {
  const response = await apiJson('/api/uploads/presign', {
    method: 'POST',
    email,
    body: validPresignRequest(groupId, { originalSizeBytes: original.byteLength }),
  })
  expect(response.status).toBe(200)
  return PresignUploadResponseSchema.parse(await response.json())
}

function finalizeBody(mediaId: string, groupId = GROUPS.alpha.id): CreateMediaRequest {
  return {
    mediaId,
    groupId,
    kind: 'photo',
    originalExt: 'jpg',
    originalContentType: 'image/jpeg',
    fileName: 'reconcile-test.jpg',
    width: 4,
    height: 3,
    duration: null,
    caption: null,
  }
}

async function ageSession(mediaId: string, ageMs = 25 * 60 * 60 * 1000): Promise<void> {
  const createdAt = new Date(Date.now() - ageMs).toISOString()
  await env.DB.prepare('UPDATE upload_sessions SET created_at = ? WHERE media_id = ?')
    .bind(createdAt, mediaId)
    .run()
}

async function sessionExists(mediaId: string): Promise<boolean> {
  return (
    (await env.DB.prepare('SELECT 1 FROM upload_sessions WHERE media_id = ?')
      .bind(mediaId)
      .first()) !== null
  )
}

async function objectExists(key: string): Promise<boolean> {
  return (await env.MEDIA_BUCKET.head(key)) !== null
}

async function putAllObjects(
  presign: PresignUploadResponse,
  original: Uint8Array,
  email = USERS.alice.email,
): Promise<void> {
  for (const [target, payload] of [
    [presign.uploads.original, original],
    [presign.uploads.display, encode('display jpeg')],
    [presign.uploads.thumb, encode('thumb jpeg')],
  ] as const) {
    expect((await putUploadTarget(target, payload, email)).status).toBe(200)
  }
}

describe('POST /api/admin/reconcile', () => {
  it('reaps expired abandoned uploads, preserves fresh sessions, and makes stale finalize fail closed', async () => {
    const staleOriginal = encode('stale abandoned original bytes')
    const stale = await createPresignForOriginal(staleOriginal)
    expect(
      (await putUploadTarget(stale.uploads.original, staleOriginal, USERS.alice.email)).status,
    ).toBe(200)
    const staleKeys = mediaKeys(GROUPS.alpha.id, stale.mediaId, 'jpg')

    const freshOriginal = encode('fresh in-progress original bytes')
    const fresh = await createPresignForOriginal(freshOriginal)
    expect(
      (await putUploadTarget(fresh.uploads.original, freshOriginal, USERS.alice.email)).status,
    ).toBe(200)
    const freshKeys = mediaKeys(GROUPS.alpha.id, fresh.mediaId, 'jpg')

    await ageSession(stale.mediaId)

    const response = await apiJson('/api/admin/reconcile', {
      method: 'POST',
      email: USERS.admin.email,
    })
    expect(response.status).toBe(200)
    const report = ReconcileReportSchema.parse(await response.json())
    expect(report).toMatchObject({
      expiredUploadSessionsFound: 1,
      expiredUploadSessionsReaped: 1,
      purgeTasksFailed: 0,
      purgeTasksRemaining: 0,
      orphanObjectsQueued: 0,
    })
    expect(report.purgeTasksPurged).toBeGreaterThanOrEqual(3)

    expect(await sessionExists(stale.mediaId)).toBe(false)
    expect(await objectExists(staleKeys.original)).toBe(false)
    expect(await sessionExists(fresh.mediaId)).toBe(true)
    expect(await objectExists(freshKeys.original)).toBe(true)

    // Once reaped, the old media id can never become gallery-visible.
    const staleFinalize = await apiJson('/api/media', {
      method: 'POST',
      email: USERS.alice.email,
      body: finalizeBody(stale.mediaId),
    })
    await expectApiError(staleFinalize, 404, 'upload_session_not_found')
  })

  it('cleans the stale half of a re-presigned retry while leaving the replacement upload finalizable', async () => {
    const original = encode('retryable original bytes')
    const first = await createPresignForOriginal(original)
    expect(
      (await putUploadTarget(first.uploads.original, original, USERS.alice.email)).status,
    ).toBe(200)
    const firstKeys = mediaKeys(GROUPS.alpha.id, first.mediaId, 'jpg')

    // The web uploader discards a stale presign and allocates a replacement id.
    const replacement = await createPresignForOriginal(original)
    await putAllObjects(replacement, original)
    const replacementKeys = mediaKeys(GROUPS.alpha.id, replacement.mediaId, 'jpg')

    await ageSession(first.mediaId)
    const response = await apiJson('/api/admin/reconcile', {
      method: 'POST',
      email: USERS.admin.email,
    })
    expect(response.status).toBe(200)
    const report = ReconcileReportSchema.parse(await response.json())
    expect(report.expiredUploadSessionsReaped).toBe(1)

    expect(await sessionExists(first.mediaId)).toBe(false)
    expect(await objectExists(firstKeys.original)).toBe(false)
    expect(await sessionExists(replacement.mediaId)).toBe(true)
    expect(await objectExists(replacementKeys.original)).toBe(true)

    const finalize = await apiJson('/api/media', {
      method: 'POST',
      email: USERS.alice.email,
      body: finalizeBody(replacement.mediaId),
    })
    expect(finalize.status).toBe(200)
    const media = MediaSchema.parse(await finalize.json())
    expect(media.id).toBe(replacement.mediaId)
    expect(await sessionExists(replacement.mediaId)).toBe(false)
  })
})

describe('scheduled reconciliation and orphan sweeping', () => {
  it('sweeps R2 objects without D1 references while preserving live media', async () => {
    const live = await seedMedia()
    const orphanKey = `${GROUPS.alpha.id}/${crypto.randomUUID()}/original.jpg`
    await env.MEDIA_BUCKET.put(orphanKey, encode('orphaned bytes'), {
      httpMetadata: { contentType: 'image/jpeg' },
    })
    expect(await objectExists(orphanKey)).toBe(true)

    const ctx = createExecutionContext()
    const scheduled = worker.scheduled
    expect(scheduled).toBeTypeOf('function')
    if (scheduled) {
      await scheduled(createScheduledController(), env as unknown as WorkerEnv, ctx)
    }
    await waitOnExecutionContext(ctx)

    expect(await objectExists(orphanKey)).toBe(false)
    expect(await objectExists(live.keys.original)).toBe(true)
    expect(await objectExists(live.keys.display)).toBe(true)
    expect(await objectExists(live.keys.thumb)).toBe(true)
  })

  it('preserves active archive plans during orphan sweeping and sweeps only expired ones', async () => {
    await seedMedia()
    const infoResponse = await apiFetch(groupArchiveInfoUrl(GROUPS.alpha.id), {
      email: USERS.alice.email,
    })
    expect(infoResponse.status).toBe(200)
    const info = ArchiveInfoResponseSchema.parse(await infoResponse.json())
    const activeKey = archivePlanKey(info.planId)
    expect(await objectExists(activeKey)).toBe(true)

    // Expired plans are bucket residue the sweep should reclaim; malformed keys
    // under the self-managed prefix are left alone conservatively.
    const expiredKey = `_archive-plans/${String(Date.now() - 60_000).padStart(16, '0')}-${crypto.randomUUID()}.json`
    const malformedKey = `_archive-plans/not-a-plan-key`
    await env.MEDIA_BUCKET.put(expiredKey, encode('{}'))
    await env.MEDIA_BUCKET.put(malformedKey, encode('{}'))

    const ctx = createExecutionContext()
    const scheduled = worker.scheduled
    expect(scheduled).toBeTypeOf('function')
    if (scheduled) {
      await scheduled(createScheduledController(), env as unknown as WorkerEnv, ctx)
    }
    await waitOnExecutionContext(ctx)

    expect(await objectExists(activeKey)).toBe(true)
    expect(await objectExists(expiredKey)).toBe(false)
    expect(await objectExists(malformedKey)).toBe(true)
  })

  it('records failed purge attempts with their error and retries them to completion', async () => {
    const key = `${GROUPS.alpha.id}/cascade-purge-failure/original.jpg`
    await env.MEDIA_BUCKET.put(key, encode('cascade blob'), {
      httpMetadata: { contentType: 'image/jpeg' },
    })
    await enqueuePurgeTasks(env.DB, [key], 'group_cascade')

    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const failingBucket = {
        delete: async () => {
          throw new Error('injected R2 outage')
        },
      } as unknown as R2Bucket
      const first = await processPurgeTasks(env.DB, failingBucket)
      expect(first).toMatchObject({ attempted: 1, purged: 0, failed: 1, remaining: 1 })
    } finally {
      consoleError.mockRestore()
    }

    const task = await env.DB.prepare(
      'SELECT attempts, last_error FROM r2_purge_tasks WHERE r2_key = ?',
    )
      .bind(key)
      .first<{ attempts: number; last_error: string | null }>()
    expect(task?.attempts).toBe(1)
    expect(task?.last_error).toContain('injected R2 outage')
    expect(await objectExists(key)).toBe(true)

    const retry = await processPurgeTasks(env.DB, env.MEDIA_BUCKET)
    expect(retry).toMatchObject({ attempted: 1, purged: 1, failed: 0, remaining: 0 })
    expect(await objectExists(key)).toBe(false)
    expect(
      (await env.DB.prepare('SELECT 1 FROM r2_purge_tasks WHERE r2_key = ?').bind(key).first()) ===
        null,
    ).toBe(true)
  })
})

describe('cascade coverage for pending upload sessions', () => {
  it('deleting a group removes pending session rows and their partial R2 objects', async () => {
    const original = encode('pending group cascade original')
    const presign = await createPresignForOriginal(original)
    expect(
      (await putUploadTarget(presign.uploads.original, original, USERS.alice.email)).status,
    ).toBe(200)
    const keys = mediaKeys(GROUPS.alpha.id, presign.mediaId, 'jpg')

    const response = await apiJson(`/api/admin/groups/${GROUPS.alpha.id}`, {
      method: 'DELETE',
      email: USERS.admin.email,
    })
    expect(response.status).toBe(200)

    expect(await sessionExists(presign.mediaId)).toBe(false)
    expect(await objectExists(keys.original)).toBe(false)
    expect(
      (await env.DB.prepare('SELECT 1 FROM r2_purge_tasks WHERE r2_key = ?')
        .bind(keys.original)
        .first()) === null,
    ).toBe(true)
  })

  it('deleting a member removes pending session rows and their partial R2 objects', async () => {
    const original = encode('pending member cascade original')
    const presign = await createPresignForOriginal(original, USERS.bob.email)
    expect(
      (await putUploadTarget(presign.uploads.original, original, USERS.bob.email)).status,
    ).toBe(200)
    const keys = mediaKeys(GROUPS.alpha.id, presign.mediaId, 'jpg')

    const response = await apiJson(`/api/admin/users/${USERS.bob.id}`, {
      method: 'DELETE',
      email: USERS.admin.email,
    })
    expect(response.status).toBe(200)

    expect(await sessionExists(presign.mediaId)).toBe(false)
    expect(await objectExists(keys.original)).toBe(false)
    expect(
      (await env.DB.prepare('SELECT 1 FROM r2_purge_tasks WHERE r2_key = ?')
        .bind(keys.original)
        .first()) === null,
    ).toBe(true)
  })
})
