import { ListMediaResponseSchema, MediaSchema } from '@cf-mediashare/shared'
import { env } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'
import {
  apiFetch,
  apiJson,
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

async function bodyText(response: Response): Promise<string> {
  return new TextDecoder().decode(await response.arrayBuffer())
}

async function mediaRowExists(id: string): Promise<boolean> {
  return (await env.DB.prepare('SELECT 1 FROM media WHERE id = ?').bind(id).first()) !== null
}

async function objectExists(key: string): Promise<boolean> {
  return (await env.MEDIA_BUCKET.head(key)) !== null
}

describe('GET media serve URLs', () => {
  it('streams originals and derivatives to any member of the owning group', async () => {
    const media = await seedMedia({
      originalBytes: encode('0123456789'),
      displayBytes: encode('display jpeg'),
      thumbBytes: encode('thumb jpeg'),
    })

    const original = await apiFetch(`/api/media/${media.id}/original`, {
      email: USERS.bob.email,
    })
    expect(original.status).toBe(200)
    expect(await bodyText(original)).toBe('0123456789')
    expect(original.headers.get('content-type')).toBe('image/jpeg')
    expect(original.headers.get('content-length')).toBe(String(media.originalBytes.byteLength))
    expect(original.headers.get('accept-ranges')).toBe('bytes')
    expect(original.headers.get('cache-control')).toBe('private, max-age=3600')
    expect(original.headers.get('etag')).toBeTruthy()

    const display = await apiFetch(`/api/media/${media.id}/display`, {
      email: USERS.bob.email,
      // A range keeps this response out of the edge cache while exercising the
      // same derivative serve path and cache policy headers.
      headers: { range: 'bytes=0-' },
    })
    expect(display.status).toBe(206)
    expect(await bodyText(display)).toBe('display jpeg')
    expect(display.headers.get('content-type')).toBe('image/jpeg')
    expect(display.headers.get('cache-control')).toBe('private, max-age=31536000, immutable')
  })

  it('forbids cross-group, group-less, and non-member-admin reads of originals and downloads', async () => {
    const media = await seedMedia()

    for (const email of [USERS.carol.email, USERS.outsider.email, USERS.admin.email]) {
      for (const suffix of ['original', 'display', 'download']) {
        const response = await apiFetch(`/api/media/${media.id}/${suffix}`, { email })
        await expectApiError(response, 403, 'forbidden')
      }
    }
  })

  it('returns 404 for unknown media ids and unknown tiers', async () => {
    const media = await seedMedia()

    await expectApiError(
      await apiFetch(`/api/media/${crypto.randomUUID()}/original`, {
        email: USERS.alice.email,
      }),
      404,
      'not_found',
    )
    await expectApiError(
      await apiFetch(`/api/media/${media.id}/poster`, { email: USERS.alice.email }),
      404,
      'not_found',
    )
  })

  it('lists only media from the requested group and never leaks R2 keys', async () => {
    const first = await seedMedia({ fileName: 'alpha-one.jpg' })
    const second = await seedMedia({ fileName: 'alpha-two.jpg' })
    await seedMedia({
      groupId: GROUPS.beta.id,
      uploaderId: USERS.carol.id,
      fileName: 'beta-only.jpg',
    })

    const response = await apiFetch(`/api/groups/${GROUPS.alpha.id}/media`, {
      email: USERS.alice.email,
    })
    expect(response.status).toBe(200)
    const list = ListMediaResponseSchema.parse(await response.json())
    expect(new Set(list.items.map((item) => item.id))).toEqual(new Set([first.id, second.id]))
    expect(list.nextCursor).toBeNull()
    for (const item of list.items) {
      for (const key of Object.keys(item)) {
        expect(key).not.toMatch(/^r2/i)
      }
    }

    await expectApiError(
      await apiFetch(`/api/groups/${GROUPS.alpha.id}/media`, { email: USERS.carol.email }),
      403,
      'forbidden',
    )
  })
})

describe('range and conditional media responses', () => {
  it('serves a byte range with 206, Content-Range, and the sliced bytes', async () => {
    const media = await seedMedia({ originalBytes: encode('0123456789') })

    const response = await apiFetch(`/api/media/${media.id}/original`, {
      email: USERS.alice.email,
      headers: { range: 'bytes=2-5' },
    })

    expect(response.status).toBe(206)
    expect(await bodyText(response)).toBe('2345')
    expect(response.headers.get('content-range')).toBe('bytes 2-5/10')
    expect(response.headers.get('content-length')).toBe('4')
    expect(response.headers.get('accept-ranges')).toBe('bytes')
  })

  it('returns 416 with the object size for an unsatisfiable range', async () => {
    const media = await seedMedia({ originalBytes: encode('0123456789') })

    const response = await apiFetch(`/api/media/${media.id}/original`, {
      email: USERS.alice.email,
      headers: { range: 'bytes=99-100' },
    })

    await expectApiError(response, 416, 'range_not_satisfiable')
    expect(response.headers.get('content-range')).toBe('bytes */10')
  })

  it('honors If-None-Match with a 304 and revalidates a mismatched etag', async () => {
    const media = await seedMedia({ originalBytes: encode('conditional bytes') })
    const first = await apiFetch(`/api/media/${media.id}/original`, {
      email: USERS.alice.email,
    })
    expect(first.status).toBe(200)
    const etag = first.headers.get('etag')
    expect(etag).toBeTruthy()
    await first.arrayBuffer()

    const revalidated = await apiFetch(`/api/media/${media.id}/original`, {
      email: USERS.alice.email,
      headers: { 'if-none-match': etag ?? '' },
    })
    expect(revalidated.status).toBe(304)
    expect((await revalidated.arrayBuffer()).byteLength).toBe(0)
    expect(revalidated.headers.get('etag')).toBe(etag)

    const stale = await apiFetch(`/api/media/${media.id}/original`, {
      email: USERS.alice.email,
      headers: { 'if-none-match': '"stale-etag"' },
    })
    expect(stale.status).toBe(200)
    expect(await bodyText(stale)).toBe('conditional bytes')
  })
})

describe('download, caption, and delete authorization', () => {
  it('downloads the original as an attachment with private caching', async () => {
    const media = await seedMedia({
      fileName: 'hello world.jpg',
      originalBytes: encode('download me'),
    })

    const response = await apiFetch(`/api/media/${media.id}/download`, {
      email: USERS.bob.email,
    })

    expect(response.status).toBe(200)
    expect(await bodyText(response)).toBe('download me')
    expect(response.headers.get('content-type')).toBe('image/jpeg')
    expect(response.headers.get('content-length')).toBe(String(media.sizeBytes))
    expect(response.headers.get('content-disposition')).toBe(
      'attachment; filename="hello world.jpg"; filename*=UTF-8\'\'hello%20world.jpg',
    )
    expect(response.headers.get('cache-control')).toBe('private, max-age=3600')
  })

  it('allows caption edits only by the uploader or an admin', async () => {
    const media = await seedMedia()

    for (const email of [USERS.bob.email, USERS.carol.email, USERS.outsider.email]) {
      const response = await apiJson(`/api/media/${media.id}`, {
        method: 'PATCH',
        email,
        body: { caption: 'not allowed' },
      })
      await expectApiError(response, 403, 'forbidden')
    }

    const uploaderResponse = await apiJson(`/api/media/${media.id}`, {
      method: 'PATCH',
      email: USERS.alice.email,
      body: { caption: 'uploader caption' },
    })
    expect(uploaderResponse.status).toBe(200)
    const uploaderUpdate = MediaSchema.parse(await uploaderResponse.json())
    expect(uploaderUpdate.caption).toBe('uploader caption')

    // Admins can moderate any item even when they are not members of its group.
    const adminResponse = await apiJson(`/api/media/${media.id}`, {
      method: 'PATCH',
      email: USERS.admin.email,
      body: { caption: 'admin caption' },
    })
    expect(adminResponse.status).toBe(200)
    const adminUpdate = MediaSchema.parse(await adminResponse.json())
    expect(adminUpdate.caption).toBe('admin caption')
  })

  it('forbids deletes by non-uploaders, then removes D1 and all three R2 objects for the uploader', async () => {
    const media = await seedMedia()

    for (const email of [USERS.bob.email, USERS.carol.email]) {
      const response = await apiFetch(`/api/media/${media.id}`, {
        method: 'DELETE',
        email,
      })
      await expectApiError(response, 403, 'forbidden')
    }
    expect(await mediaRowExists(media.id)).toBe(true)
    expect(await objectExists(media.keys.original)).toBe(true)
    expect(await objectExists(media.keys.display)).toBe(true)
    expect(await objectExists(media.keys.thumb)).toBe(true)

    const response = await apiFetch(`/api/media/${media.id}`, {
      method: 'DELETE',
      email: USERS.alice.email,
    })
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ ok: true })

    expect(await mediaRowExists(media.id)).toBe(false)
    expect(await objectExists(media.keys.original)).toBe(false)
    expect(await objectExists(media.keys.display)).toBe(false)
    expect(await objectExists(media.keys.thumb)).toBe(false)
  })

  it('requires the uploader to remain in the group, while retaining admin moderation', async () => {
    const media = await seedMedia()
    await env.DB.prepare('DELETE FROM memberships WHERE user_id = ? AND group_id = ?')
      .bind(USERS.alice.id, GROUPS.alpha.id)
      .run()

    await expectApiError(
      await apiJson(`/api/media/${media.id}`, {
        method: 'PATCH',
        email: USERS.alice.email,
        body: { caption: 'no longer a member' },
      }),
      403,
      'forbidden',
    )
    await expectApiError(
      await apiFetch(`/api/media/${media.id}`, {
        method: 'DELETE',
        email: USERS.alice.email,
      }),
      403,
      'forbidden',
    )

    const adminDelete = await apiFetch(`/api/media/${media.id}`, {
      method: 'DELETE',
      email: USERS.admin.email,
    })
    expect(adminDelete.status).toBe(200)
    expect(await mediaRowExists(media.id)).toBe(false)
  })
})
