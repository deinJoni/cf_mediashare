import { MediaSchema, PresignUploadResponseSchema } from '@cf-mediashare/shared'
import type { CreateMediaRequest, PresignUploadResponse } from '@cf-mediashare/shared'
import { env } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'
import { mediaKeys } from '../src/lib/keys.js'
import {
  apiFetch,
  apiJson,
  expectApiError,
  GROUPS,
  putUploadTarget,
  USERS,
  useIntegrationFixture,
  uploadPhoto,
  validPresignRequest,
} from './helpers.js'

useIntegrationFixture()

function encode(value: string): Uint8Array {
  return new TextEncoder().encode(value)
}

async function bodyText(response: Response): Promise<string> {
  return new TextDecoder().decode(await response.arrayBuffer())
}

async function createPresign(
  email: string = USERS.alice.email,
  groupId: string = GROUPS.alpha.id,
): Promise<PresignUploadResponse> {
  const response = await apiJson('/api/uploads/presign', {
    method: 'POST',
    email,
    body: validPresignRequest(groupId),
  })
  expect(response.status).toBe(200)
  return PresignUploadResponseSchema.parse(await response.json())
}

function finalizeBody(
  mediaId: string,
  groupId = GROUPS.alpha.id,
  overrides: Partial<CreateMediaRequest> = {},
): CreateMediaRequest {
  return {
    mediaId,
    groupId,
    kind: 'photo',
    originalExt: 'jpg',
    originalContentType: 'image/jpeg',
    fileName: 'finalize-test.jpg',
    width: 4,
    height: 3,
    duration: null,
    caption: null,
    ...overrides,
  }
}

describe('POST /api/uploads/presign validation and authorization', () => {
  it('rejects unsupported original content types at the contract boundary', async () => {
    const response = await apiJson('/api/uploads/presign', {
      method: 'POST',
      email: USERS.alice.email,
      body: { ...validPresignRequest(), originalContentType: 'text/plain' },
    })

    await expectApiError(response, 400, 'bad_request')
  })

  it('rejects a kind/content-type mismatch that the shared schema cannot express', async () => {
    const response = await apiJson('/api/uploads/presign', {
      method: 'POST',
      email: USERS.alice.email,
      body: validPresignRequest(GROUPS.alpha.id, {
        kind: 'photo',
        originalContentType: 'video/mp4',
        originalExt: 'mp4',
      }),
    })

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toMatchObject({
      error: 'bad_request',
      message: expect.stringContaining('does not match kind'),
    })
  })

  it.each([
    ['a member of another group', USERS.carol.email],
    ['a member with no groups', USERS.outsider.email],
  ])('forbids %s from presigning into the group', async (_label, email) => {
    const response = await apiJson('/api/uploads/presign', {
      method: 'POST',
      email,
      body: validPresignRequest(GROUPS.alpha.id),
    })

    await expectApiError(response, 403, 'forbidden')
  })

  it('rejects a claimed original size above the configured cap', async () => {
    const response = await apiJson('/api/uploads/presign', {
      method: 'POST',
      email: USERS.alice.email,
      body: validPresignRequest(GROUPS.alpha.id, { originalSizeBytes: 1025 }),
    })

    await expectApiError(response, 413, 'payload_too_large')
  })

  it('returns same-origin proxy PUT targets when R2 S3 credentials are absent', async () => {
    const response = await apiJson('/api/uploads/presign', {
      method: 'POST',
      email: USERS.alice.email,
      body: validPresignRequest(GROUPS.alpha.id),
    })

    expect(response.status).toBe(200)
    const presign = PresignUploadResponseSchema.parse(await response.json())
    expect(presign.mediaId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    )
    expect(presign.uploads.original).toEqual({
      url: `/api/upload-proxy/${GROUPS.alpha.id}/${presign.mediaId}/original.jpg`,
      method: 'PUT',
      headers: { 'Content-Type': 'image/jpeg' },
    })
    expect(presign.uploads.display).toEqual({
      url: `/api/upload-proxy/${GROUPS.alpha.id}/${presign.mediaId}/display.jpg`,
      method: 'PUT',
      headers: { 'Content-Type': 'image/jpeg' },
    })
    expect(presign.uploads.thumb).toEqual({
      url: `/api/upload-proxy/${GROUPS.alpha.id}/${presign.mediaId}/thumb.jpg`,
      method: 'PUT',
      headers: { 'Content-Type': 'image/jpeg' },
    })
    expect(response.headers.get('cache-control')).toBe('private, no-store')
  })
})

describe('PUT /api/upload-proxy/:groupId/:mediaId/:fileName', () => {
  it('forbids a non-member from writing bytes into the group namespace', async () => {
    const presign = await createPresign()

    const response = await putUploadTarget(
      presign.uploads.original,
      encode('cross-group bytes'),
      USERS.carol.email,
    )

    await expectApiError(response, 403, 'forbidden')
  })

  it('percent-encodes arbitrary group ids in targets and decodes them back to the same R2 key', async () => {
    const groupId = 'family/2024 photos?#%'
    await env.DB.batch([
      env.DB.prepare('INSERT INTO groups (id, name) VALUES (?, ?)').bind(groupId, 'Special Group'),
      env.DB.prepare('INSERT INTO memberships (user_id, group_id) VALUES (?, ?)').bind(
        USERS.alice.id,
        groupId,
      ),
    ])

    const presign = await createPresign(USERS.alice.email, groupId)
    const encodedGroupId = encodeURIComponent(groupId)
    expect(presign.uploads.original.url).toBe(
      `/api/upload-proxy/${encodedGroupId}/${presign.mediaId}/original.jpg`,
    )

    const payload = encode('special group original bytes')
    const putResponse = await putUploadTarget(presign.uploads.original, payload, USERS.alice.email)
    expect(putResponse.status).toBe(200)
    const keys = mediaKeys(groupId, presign.mediaId, 'jpg')
    expect(await env.MEDIA_BUCKET.head(keys.original)).not.toBeNull()
  })

  it('rejects malformed media ids and file names so the proxy cannot write arbitrary keys', async () => {
    for (const path of [
      `/api/upload-proxy/${GROUPS.alpha.id}/not-a-uuid/original.jpg`,
      `/api/upload-proxy/${GROUPS.alpha.id}/${crypto.randomUUID()}/evil.txt`,
    ]) {
      const response = await apiFetch(path, {
        method: 'PUT',
        email: USERS.alice.email,
        headers: { 'content-type': 'image/jpeg', 'content-length': '1' },
        body: encode('x'),
      })

      await expectApiError(response, 400, 'bad_request')
    }
  })

  it('rejects a proxied object whose actual content length exceeds the configured cap', async () => {
    const presign = await createPresign()

    const response = await putUploadTarget(
      presign.uploads.original,
      new Uint8Array(1025),
      USERS.alice.email,
    )

    await expectApiError(response, 413, 'payload_too_large')
  })

  it('makes finalized media immutable through the upload proxy', async () => {
    const media = await uploadPhoto()

    const response = await apiFetch(
      `/api/upload-proxy/${GROUPS.alpha.id}/${media.id}/original.jpg`,
      {
        method: 'PUT',
        email: USERS.alice.email,
        headers: { 'content-type': 'image/jpeg', 'content-length': '1' },
        body: encode('x'),
      },
    )

    await expectApiError(response, 409, 'conflict')
  })
})

describe('POST /api/media finalize', () => {
  it('fails with upload_incomplete when any of the three objects is missing', async () => {
    const presign = await createPresign()
    const original = encode('original bytes')
    const display = encode('display bytes')

    expect(
      (await putUploadTarget(presign.uploads.original, original, USERS.alice.email)).status,
    ).toBe(200)
    expect(
      (await putUploadTarget(presign.uploads.display, display, USERS.alice.email)).status,
    ).toBe(200)

    const response = await apiJson('/api/media', {
      method: 'POST',
      email: USERS.alice.email,
      body: finalizeBody(presign.mediaId),
    })

    await expectApiError(response, 400, 'upload_incomplete')
  })

  it('checks group membership before accepting a finalize', async () => {
    const presign = await createPresign()
    for (const target of [
      presign.uploads.original,
      presign.uploads.display,
      presign.uploads.thumb,
    ]) {
      expect((await putUploadTarget(target, encode('bytes'), USERS.alice.email)).status).toBe(200)
    }

    const response = await apiJson('/api/media', {
      method: 'POST',
      email: USERS.carol.email,
      body: finalizeBody(presign.mediaId),
    })

    await expectApiError(response, 403, 'forbidden')
  })

  it('rejects and purges an oversized original measured in R2, covering the direct-upload enforcement path', async () => {
    const presign = await createPresign()
    const keys = mediaKeys(GROUPS.alpha.id, presign.mediaId, 'jpg')
    await Promise.all([
      env.MEDIA_BUCKET.put(keys.original, new Uint8Array(1025), {
        httpMetadata: { contentType: 'image/jpeg' },
      }),
      env.MEDIA_BUCKET.put(keys.display, encode('display'), {
        httpMetadata: { contentType: 'image/jpeg' },
      }),
      env.MEDIA_BUCKET.put(keys.thumb, encode('thumb'), {
        httpMetadata: { contentType: 'image/jpeg' },
      }),
    ])

    const response = await apiJson('/api/media', {
      method: 'POST',
      email: USERS.alice.email,
      body: finalizeBody(presign.mediaId),
    })

    await expectApiError(response, 413, 'payload_too_large')
    expect(await env.MEDIA_BUCKET.head(keys.original)).toBeNull()
    expect(await env.MEDIA_BUCKET.head(keys.display)).toBeNull()
    expect(await env.MEDIA_BUCKET.head(keys.thumb)).toBeNull()
  })

  it('rejects a finalize kind/content-type mismatch', async () => {
    const presign = await createPresign()

    const response = await apiJson('/api/media', {
      method: 'POST',
      email: USERS.alice.email,
      body: finalizeBody(presign.mediaId, GROUPS.alpha.id, {
        kind: 'video',
        originalContentType: 'image/jpeg',
      }),
    })

    await expectApiError(response, 400, 'bad_request')
  })

  it('serves bytes uploaded through the complete presign/proxy/finalize flow', async () => {
    const originalBytes = encode('end-to-end original bytes')
    const media = await uploadPhoto(USERS.alice.email, GROUPS.alpha.id, { originalBytes })

    const response = await apiFetch(`/api/media/${media.id}/original`, {
      email: USERS.bob.email,
    })
    expect(response.status).toBe(200)
    expect(await bodyText(response)).toBe('end-to-end original bytes')
    expect(response.headers.get('content-length')).toBe(String(originalBytes.byteLength))
  })

  it('creates media from measured R2 state, is idempotent for the uploader, and conflicts for others', async () => {
    const presign = await createPresign()
    const original = encode('the original bytes that R2 measures')
    expect(original.byteLength).not.toBe(32) // presign claimed 32; finalize must measure R2
    const display = encode('display')
    const thumb = encode('thumb')
    for (const [target, payload] of [
      [presign.uploads.original, original],
      [presign.uploads.display, display],
      [presign.uploads.thumb, thumb],
    ] as const) {
      expect((await putUploadTarget(target, payload, USERS.alice.email)).status).toBe(200)
    }

    const body = finalizeBody(presign.mediaId)
    const firstResponse = await apiJson('/api/media', {
      method: 'POST',
      email: USERS.alice.email,
      body,
    })
    expect(firstResponse.status).toBe(200)
    const first = MediaSchema.parse(await firstResponse.json())

    expect(first).toMatchObject({
      id: presign.mediaId,
      groupId: GROUPS.alpha.id,
      uploaderId: USERS.alice.id,
      uploaderEmail: USERS.alice.email,
      fileName: 'finalize-test.jpg',
      sizeBytes: original.byteLength,
    })
    for (const key of Object.keys(first)) {
      expect(key).not.toMatch(/^r2/i)
    }

    const retryResponse = await apiJson('/api/media', {
      method: 'POST',
      email: USERS.alice.email,
      body,
    })
    expect(retryResponse.status).toBe(200)
    const retry = MediaSchema.parse(await retryResponse.json())
    expect(retry).toEqual(first)

    const otherUploaderResponse = await apiJson('/api/media', {
      method: 'POST',
      email: USERS.bob.email,
      body,
    })
    await expectApiError(otherUploaderResponse, 409, 'conflict')
  })
})
