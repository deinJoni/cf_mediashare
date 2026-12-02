import { ArchiveInfoResponseSchema, zipPlannedSize } from '@cf-mediashare/shared'
import { env } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'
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

describe('archive authorization', () => {
  it('forbids archive info and zip reads for non-members of the owning group', async () => {
    const media = await seedMedia()

    for (const email of [USERS.carol.email, USERS.outsider.email, USERS.admin.email]) {
      await expectApiError(
        await apiFetch(`/api/groups/${GROUPS.alpha.id}/archive/info`, { email }),
        403,
        'forbidden',
      )
      await expectApiError(
        await apiFetch(`/api/groups/${GROUPS.alpha.id}/archive?part=1`, { email }),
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

    const response = await apiFetch(`/api/groups/${GROUPS.alpha.id}/archive?part=1`, {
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

  it('validates selection ids and part numbers', async () => {
    await seedMedia()

    await expectApiError(
      await apiFetch(`/api/groups/${GROUPS.alpha.id}/archive?ids=not-a-uuid`, {
        email: USERS.alice.email,
      }),
      400,
      'bad_request',
    )
    await expectApiError(
      await apiFetch(`/api/groups/${GROUPS.alpha.id}/archive?part=0`, {
        email: USERS.alice.email,
      }),
      400,
      'bad_request',
    )
    await expectApiError(
      await apiFetch(`/api/groups/${GROUPS.alpha.id}/archive?part=2`, {
        email: USERS.alice.email,
      }),
      404,
      'not_found',
    )
  })

  it('reports an empty plan for an empty group and 404s its first zip part', async () => {
    await env.DB.prepare('INSERT INTO memberships (user_id, group_id) VALUES (?, ?)')
      .bind(USERS.alice.id, GROUPS.empty.id)
      .run()

    const infoResponse = await apiFetch(`/api/groups/${GROUPS.empty.id}/archive/info`, {
      email: USERS.alice.email,
    })
    expect(infoResponse.status).toBe(200)
    const info = ArchiveInfoResponseSchema.parse(await infoResponse.json())
    expect(info).toEqual({ itemCount: 0, totalBytes: 0, parts: [] })

    await expectApiError(
      await apiFetch(`/api/groups/${GROUPS.empty.id}/archive?part=1`, {
        email: USERS.alice.email,
      }),
      404,
      'not_found',
    )
  })
})
