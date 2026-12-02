import {
  ARCHIVE_PART_MAX_BYTES,
  ARCHIVE_PLAN_EXPIRED_ERROR,
  ARCHIVE_PLAN_NOT_FOUND_ERROR,
  ARCHIVE_SELECTION_BYTE_LIMIT_ERROR,
  ARCHIVE_SELECTION_COUNT_LIMIT_ERROR,
  ArchiveInfoResponseSchema,
  groupArchiveInfoUrl,
  groupArchiveUrl,
  zipPlannedSize,
} from '@cf-mediashare/shared'
import type { ArchiveInfoResponse } from '@cf-mediashare/shared'
import { env } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'
import { archivePlanKey, cleanupExpiredArchivePlans } from '../src/lib/archive-plans.js'
import {
  apiFetch,
  expectApiError,
  GROUPS,
  seedMedia,
  USERS,
  useIntegrationFixture,
} from './helpers.js'

useIntegrationFixture()

function encode(value: string): Uint8Array {
  return new TextEncoder().encode(value)
}

async function responseBytes(response: Response): Promise<Uint8Array> {
  return new Uint8Array(await response.arrayBuffer())
}

/** ASCII zip entry names survive UTF-8 decoding even though the container is binary. */
function zipText(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes)
}

async function createPlan(
  groupId: string = GROUPS.alpha.id,
  email: string = USERS.alice.email,
): Promise<ArchiveInfoResponse> {
  const response = await apiFetch(groupArchiveInfoUrl(groupId), { email })
  expect(response.status).toBe(200)
  return ArchiveInfoResponseSchema.parse(await response.json())
}

interface BatchArchiveItem {
  id: string
  fileName: string
  originalKey: string
  createdAt: string
  sizeBytes: number
}

/**
 * Seed many archive-readable rows without paying for three R2 objects per row.
 * All rows share one tiny original object except the newest row, which gets its
 * own key so a test can delete exactly that backing object. Rows are returned
 * oldest-first by index; their timestamps are distinct seconds, so SQL's
 * newest-first ordering is deterministic (`items[count - 1]` first).
 */
async function seedArchiveBatch(count: number): Promise<BatchArchiveItem[]> {
  const payload = encode('x')
  const sharedKey = `archive-test/${crypto.randomUUID()}/shared-original.jpg`
  const newestKey = `archive-test/${crypto.randomUUID()}/newest-original.jpg`
  await Promise.all([
    env.MEDIA_BUCKET.put(sharedKey, payload),
    env.MEDIA_BUCKET.put(newestKey, payload),
  ])

  const baseMs = Date.UTC(2024, 0, 1)
  const items: BatchArchiveItem[] = []
  for (let index = 0; index < count; index++) {
    const originalKey = index === count - 1 ? newestKey : sharedKey
    items.push({
      id: crypto.randomUUID(),
      fileName: `bulk-${String(index).padStart(4, '0')}.jpg`,
      originalKey,
      createdAt: new Date(baseMs + index * 1000).toISOString(),
      sizeBytes: payload.byteLength,
    })
  }

  // 50 rows × 15 bound values stays comfortably inside SQLite's variable limit.
  for (let start = 0; start < items.length; start += 50) {
    await env.DB.batch(
      items.slice(start, start + 50).map((item) =>
        env.DB.prepare(
          `INSERT INTO media (
             id, group_id, uploader_id, kind,
             r2_key_original, r2_key_display, r2_key_thumb,
             width, height, duration, caption,
             file_name, content_type, size_bytes, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          item.id,
          GROUPS.alpha.id,
          USERS.alice.id,
          'photo',
          item.originalKey,
          `${item.originalKey}.display`,
          `${item.originalKey}.thumb`,
          2,
          2,
          null,
          null,
          item.fileName,
          'image/jpeg',
          item.sizeBytes,
          item.createdAt,
        ),
      ),
    )
  }
  return items
}

describe('archive authorization', () => {
  it('forbids archive info and zip reads for non-members of the owning group', async () => {
    const media = await seedMedia()
    const plan = await createPlan()

    for (const email of [USERS.carol.email, USERS.outsider.email, USERS.admin.email]) {
      await expectApiError(
        await apiFetch(`/api/groups/${GROUPS.alpha.id}/archive/info`, { email }),
        403,
        'forbidden',
      )
      await expectApiError(
        await apiFetch(groupArchiveUrl(GROUPS.alpha.id, plan.planId, 1), { email }),
        403,
        'forbidden',
      )
    }

    // Cross-group knowledge of the media id does not make it selectable either.
    await expectApiError(
      await apiFetch(`/api/groups/${GROUPS.beta.id}/archive?ids=${media.id}`, {
        email: USERS.carol.email,
      }),
      404,
      'not_found',
    )
  })

  it('re-checks creator identity and current membership on every plan use', async () => {
    await seedMedia()
    const plan = await createPlan()
    const url = groupArchiveUrl(GROUPS.alpha.id, plan.planId, 1)

    // Bob is in the group, but the plan capability is creator-bound. Membership
    // alone never makes a copied plan URL usable by somebody else.
    await expectApiError(
      await apiFetch(url, { email: USERS.bob.email }),
      404,
      ARCHIVE_PLAN_NOT_FOUND_ERROR,
    )
    // A non-member is stopped by the group gate before the plan is even read.
    await expectApiError(await apiFetch(url, { email: USERS.carol.email }), 403, 'forbidden')

    const creatorResponse = await apiFetch(url, { email: USERS.alice.email })
    expect(creatorResponse.status).toBe(200)
    await creatorResponse.body?.cancel()

    // Even the creator cannot replay the token under another group path.
    await env.DB.prepare('INSERT INTO memberships (user_id, group_id) VALUES (?, ?)')
      .bind(USERS.alice.id, GROUPS.beta.id)
      .run()
    await expectApiError(
      await apiFetch(groupArchiveUrl(GROUPS.beta.id, plan.planId, 1), {
        email: USERS.alice.email,
      }),
      404,
      ARCHIVE_PLAN_NOT_FOUND_ERROR,
    )

    // Membership is re-checked per use, not captured in the plan: revoking the
    // creator after planning immediately closes the download URL too.
    await env.DB.prepare('DELETE FROM memberships WHERE user_id = ? AND group_id = ?')
      .bind(USERS.alice.id, GROUPS.alpha.id)
      .run()
    await expectApiError(await apiFetch(url, { email: USERS.alice.email }), 403, 'forbidden')
  })

  it('answers a nonexistent group with the same 403 as a forbidden group', async () => {
    await expectApiError(
      await apiFetch('/api/groups/no-such-group/archive/info', { email: USERS.alice.email }),
      403,
      'forbidden',
    )
  })
})

describe('archive info and streaming zip responses', () => {
  it('plans only the requested group’s media with exact byte accounting', async () => {
    const first = await seedMedia({
      fileName: 'first.jpg',
      originalBytes: encode('first original'),
    })
    const second = await seedMedia({
      fileName: 'second.jpg',
      originalBytes: encode('second original payload'),
    })
    await seedMedia({
      groupId: GROUPS.beta.id,
      uploaderId: USERS.carol.id,
      fileName: 'beta.jpg',
      originalBytes: encode('beta bytes must not count'),
    })

    const response = await apiFetch(`/api/groups/${GROUPS.alpha.id}/archive/info`, {
      email: USERS.alice.email,
    })

    expect(response.status).toBe(200)
    const info = ArchiveInfoResponseSchema.parse(await response.json())
    const expectedBytes = first.sizeBytes + second.sizeBytes
    expect(info.planId.length).toBeGreaterThan(0)
    expect(Date.parse(info.expiresAt)).toBeGreaterThan(Date.now())
    expect(await env.MEDIA_BUCKET.head(archivePlanKey(info.planId))).not.toBeNull()
    expect(info.itemCount).toBe(2)
    expect(info.totalBytes).toBe(expectedBytes)
    expect(info.parts).toHaveLength(1)
    expect(info.parts[0]).toEqual({
      part: 1,
      itemCount: 2,
      bytes: expectedBytes,
      zipBytes: zipPlannedSize([
        { name: first.fileName, sizeBytes: first.sizeBytes },
        { name: second.fileName, sizeBytes: second.sizeBytes },
      ]),
    })
    expect(response.headers.get('cache-control')).toBe('private, no-store')
  })

  it('streams a whole-group zip part with zip content type, exact length, attachment name, and no-store cache policy', async () => {
    const first = await seedMedia({ fileName: 'first.jpg', originalBytes: encode('first') })
    const second = await seedMedia({ fileName: 'second.jpg', originalBytes: encode('second') })
    const plan = await createPlan()

    const response = await apiFetch(groupArchiveUrl(GROUPS.alpha.id, plan.planId, 1), {
      email: USERS.alice.email,
    })

    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('application/zip')
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(response.headers.get('content-disposition')).toBe(
      'attachment; filename="Alpha Family-part-1-of-1.zip"; filename*=UTF-8\'\'Alpha%20Family-part-1-of-1.zip',
    )
    const expectedLength = zipPlannedSize([
      { name: first.fileName, sizeBytes: first.sizeBytes },
      { name: second.fileName, sizeBytes: second.sizeBytes },
    ])
    expect(response.headers.get('content-length')).toBe(String(expectedLength))

    const body = await responseBytes(response)
    expect(body.byteLength).toBe(expectedLength)
    expect([body[0], body[1]]).toEqual([0x50, 0x4b]) // local zip header magic: "PK"
  })

  it('streams a bounded selection and silently excludes ids outside the group', async () => {
    const selected = await seedMedia({
      fileName: 'selected.jpg',
      originalBytes: encode('selected'),
    })
    const otherGroup = await seedMedia({
      groupId: GROUPS.beta.id,
      uploaderId: USERS.carol.id,
      fileName: 'other.jpg',
    })

    const response = await apiFetch(
      `/api/groups/${GROUPS.alpha.id}/archive?ids=${selected.id},${otherGroup.id}`,
      { email: USERS.alice.email },
    )

    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('application/zip')
    expect(response.headers.get('content-disposition')).toBe(
      'attachment; filename="Alpha Family-selection.zip"; filename*=UTF-8\'\'Alpha%20Family-selection.zip',
    )
    const expectedLength = zipPlannedSize([
      { name: selected.fileName, sizeBytes: selected.sizeBytes },
    ])
    expect(response.headers.get('content-length')).toBe(String(expectedLength))
    expect((await responseBytes(response)).byteLength).toBe(expectedLength)
  })

  it('validates selection ids, part numbers, and plan parameters', async () => {
    await seedMedia()
    const plan = await createPlan()

    await expectApiError(
      await apiFetch(`/api/groups/${GROUPS.alpha.id}/archive?ids=not-a-uuid`, {
        email: USERS.alice.email,
      }),
      400,
      'bad_request',
    )
    await expectApiError(
      await apiFetch(`/api/groups/${GROUPS.alpha.id}/archive?part=1`, {
        email: USERS.alice.email,
      }),
      400,
      'bad_request',
    )
    await expectApiError(
      await apiFetch(groupArchiveUrl(GROUPS.alpha.id, plan.planId, 0), {
        email: USERS.alice.email,
      }),
      400,
      'bad_request',
    )
    await expectApiError(
      await apiFetch(groupArchiveUrl(GROUPS.alpha.id, plan.planId, 2), {
        email: USERS.alice.email,
      }),
      404,
      'not_found',
    )
    await expectApiError(
      await apiFetch(groupArchiveUrl(GROUPS.alpha.id, crypto.randomUUID(), 1), {
        email: USERS.alice.email,
      }),
      404,
      ARCHIVE_PLAN_NOT_FOUND_ERROR,
    )
  })

  it('reports an empty plan for an empty group and 404s its first zip part', async () => {
    await env.DB.prepare('INSERT INTO memberships (user_id, group_id) VALUES (?, ?)')
      .bind(USERS.alice.id, GROUPS.empty.id)
      .run()

    const plan = await createPlan(GROUPS.empty.id)
    expect(plan).toMatchObject({ itemCount: 0, totalBytes: 0, parts: [] })
    expect(plan.planId.length).toBeGreaterThan(0)

    await expectApiError(
      await apiFetch(groupArchiveUrl(GROUPS.empty.id, plan.planId, 1), {
        email: USERS.alice.email,
      }),
      404,
      'not_found',
    )
  })
})

describe('selection archive limits', () => {
  it('rejects selections over the id count cap with a machine-readable reason', async () => {
    const ids = Array.from({ length: 100 }, () => crypto.randomUUID()).join(',')
    await expectApiError(
      await apiFetch(`/api/groups/${GROUPS.alpha.id}/archive?ids=${ids}`, {
        email: USERS.alice.email,
      }),
      400,
      ARCHIVE_SELECTION_COUNT_LIMIT_ERROR,
    )
  })

  it('rejects multi-item selections that exceed one archive byte budget', async () => {
    const huge = await seedMedia({ fileName: 'huge.jpg', originalBytes: encode('tiny') })
    const small = await seedMedia({ fileName: 'small.jpg', originalBytes: encode('tiny too') })
    await env.DB.prepare('UPDATE media SET size_bytes = ? WHERE id = ?')
      .bind(ARCHIVE_PART_MAX_BYTES, huge.id)
      .run()

    await expectApiError(
      await apiFetch(`/api/groups/${GROUPS.alpha.id}/archive?ids=${huge.id},${small.id}`, {
        email: USERS.alice.email,
      }),
      400,
      ARCHIVE_SELECTION_BYTE_LIMIT_ERROR,
    )

    // The same indivisible-item exception as bulk partitioning applies: one
    // oversized original may occupy a selection archive by itself. The test
    // only validates admission/headers; its tiny backing object is deliberately
    // inconsistent with the huge metadata because streaming is not under test.
    const single = await apiFetch(`/api/groups/${GROUPS.alpha.id}/archive?ids=${huge.id}`, {
      email: USERS.alice.email,
    })
    expect(single.status).toBe(200)
    expect(single.headers.get('content-length')).toBe(
      String(zipPlannedSize([{ name: huge.fileName, sizeBytes: ARCHIVE_PART_MAX_BYTES }])),
    )
    await single.body?.cancel()
  })
})

describe('snapshot archive plans', () => {
  it('freezes the deterministic id tiebreak order for same-timestamp items', async () => {
    const createdAt = '2024-05-01T12:00:00.000Z'
    const lowerId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee0'
    const higherId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1'
    await seedMedia({ id: lowerId, createdAt, fileName: 'tie-lower.jpg' })
    await seedMedia({ id: higherId, createdAt, fileName: 'tie-higher.jpg' })

    const plan = await createPlan()
    const object = await env.MEDIA_BUCKET.get(archivePlanKey(plan.planId))
    if (object === null) throw new Error('expected stored archive plan object')
    const stored = JSON.parse(await object.text()) as { itemIds?: string[] }

    expect(stored.itemIds).toEqual([higherId, lowerId])
  })

  it('keeps part membership fixed when inserts and deletes happen between part downloads', async () => {
    const items = await seedArchiveBatch(501)
    const oldest = items[0]!
    const boundary = items[1]!
    const newest = items[500]!
    const plan = await createPlan()
    expect(plan.parts.map((part) => part.itemCount)).toEqual([500, 1])

    // Part 1 is fetched before any concurrent write: newest 500 rows, with
    // bulk-0001 exactly on the boundary and bulk-0000 deferred to part 2.
    const firstResponse = await apiFetch(groupArchiveUrl(GROUPS.alpha.id, plan.planId, 1), {
      email: USERS.alice.email,
    })
    expect(firstResponse.status).toBe(200)
    const firstText = zipText(await responseBytes(firstResponse))
    expect(firstText.includes(boundary.fileName)).toBe(true)
    expect(firstText.includes(oldest.fileName)).toBe(false)

    // A newer upload between parts must not enter the stored plan or push the
    // boundary item into part 2 (the old live re-partitioning duplicated it).
    const inserted = await seedMedia({
      fileName: 'bulk-0501.jpg',
      originalBytes: encode('x'),
    })
    const secondResponse = await apiFetch(groupArchiveUrl(GROUPS.alpha.id, plan.planId, 2), {
      email: USERS.alice.email,
    })
    expect(secondResponse.status).toBe(200)
    const oldestOnlyZipBytes = zipPlannedSize([
      { name: oldest.fileName, sizeBytes: oldest.sizeBytes },
    ])
    expect(secondResponse.headers.get('content-length')).toBe(String(oldestOnlyZipBytes))
    const secondText = zipText(await responseBytes(secondResponse))
    expect(secondText.includes(oldest.fileName)).toBe(true)
    expect(secondText.includes(boundary.fileName)).toBe(false)
    expect(secondText.includes(inserted.fileName)).toBe(false)

    // A delete between parts must not collapse the stored two-part shape. The
    // newest row is in part 1 and has an independent backing object in this
    // fixture, so deleting it leaves part 2 streamable.
    const deleteResponse = await apiFetch(`/api/media/${newest.id}`, {
      method: 'DELETE',
      email: USERS.alice.email,
    })
    expect(deleteResponse.status).toBe(200)

    const afterDeleteResponse = await apiFetch(groupArchiveUrl(GROUPS.alpha.id, plan.planId, 2), {
      email: USERS.alice.email,
    })
    expect(afterDeleteResponse.status).toBe(200)
    expect(afterDeleteResponse.headers.get('content-length')).toBe(String(oldestOnlyZipBytes))
    const afterDeleteText = zipText(await responseBytes(afterDeleteResponse))
    expect(afterDeleteText.includes(oldest.fileName)).toBe(true)
    expect(afterDeleteText.includes(boundary.fileName)).toBe(false)

    // Documented delete semantics: the deleted row is skipped in place rather
    // than pulling another item across the part boundary. The rest of part 1
    // remains a complete, exactly sized zip.
    const stalePartResponse = await apiFetch(groupArchiveUrl(GROUPS.alpha.id, plan.planId, 1), {
      email: USERS.alice.email,
    })
    expect(stalePartResponse.status).toBe(200)
    const stalePartBytes = await responseBytes(stalePartResponse)
    expect(stalePartBytes.byteLength).toBe(Number(stalePartResponse.headers.get('content-length')))
    const stalePartText = zipText(stalePartBytes)
    expect(stalePartText.includes(newest.fileName)).toBe(false)
    expect(stalePartText.includes(boundary.fileName)).toBe(true)
    expect(stalePartText.includes(oldest.fileName)).toBe(false)

    // The immutable plan still names the deleted id; only its live-row
    // rehydration is skipped. That is what keeps the boundary deterministic.
    const storedObject = await env.MEDIA_BUCKET.get(archivePlanKey(plan.planId))
    if (storedObject === null) throw new Error('expected stored archive plan object')
    const stored = JSON.parse(await storedObject.text()) as { itemIds?: string[] }
    expect(stored.itemIds?.includes(newest.id)).toBe(true)
  })

  it('expires plans with HTTP 410 and removes the expired stored object', async () => {
    await seedMedia()
    const plan = await createPlan()
    const key = archivePlanKey(plan.planId)
    const object = await env.MEDIA_BUCKET.get(key)
    if (object === null) throw new Error('expected stored archive plan object')

    const stored = JSON.parse(await object.text()) as Record<string, unknown>
    stored.expiresAt = new Date(Date.now() - 1000).toISOString()
    await env.MEDIA_BUCKET.put(key, JSON.stringify(stored))

    await expectApiError(
      await apiFetch(groupArchiveUrl(GROUPS.alpha.id, plan.planId, 1), {
        email: USERS.alice.email,
      }),
      410,
      ARCHIVE_PLAN_EXPIRED_ERROR,
    )
    expect(await env.MEDIA_BUCKET.head(key)).toBeNull()
  })

  it('treats a malformed stored plan document as an unknown plan', async () => {
    await seedMedia()
    const plan = await createPlan()
    await env.MEDIA_BUCKET.put(archivePlanKey(plan.planId), '{not json')

    await expectApiError(
      await apiFetch(groupArchiveUrl(GROUPS.alpha.id, plan.planId, 1), {
        email: USERS.alice.email,
      }),
      404,
      ARCHIVE_PLAN_NOT_FOUND_ERROR,
    )
  })

  it('prunes expired plan objects oldest-first while keeping unexpired plans', async () => {
    const expiredKey = archivePlanKey(`0000000000000001-${crypto.randomUUID()}`)
    const futureExpiry = String(Date.now() + 60_000).padStart(16, '0')
    const futureKey = archivePlanKey(`${futureExpiry}-${crypto.randomUUID()}`)
    await Promise.all([
      env.MEDIA_BUCKET.put(expiredKey, '{}'),
      env.MEDIA_BUCKET.put(futureKey, '{}'),
    ])

    await cleanupExpiredArchivePlans(env.MEDIA_BUCKET, new Date())

    expect(await env.MEDIA_BUCKET.head(expiredKey)).toBeNull()
    expect(await env.MEDIA_BUCKET.head(futureKey)).not.toBeNull()
  })
})
