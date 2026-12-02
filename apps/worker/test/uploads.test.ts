import { MediaSchema, PresignUploadResponseSchema } from '@cf-mediashare/shared'
import type {
  CreateMediaRequest,
  PresignUploadRequest,
  PresignUploadResponse,
} from '@cf-mediashare/shared'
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
  overrides: Partial<PresignUploadRequest> = {},
): Promise<PresignUploadResponse> {
  const response = await apiJson('/api/uploads/presign', {
    method: 'POST',
    email,
    body: validPresignRequest(groupId, overrides),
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

async function sessionExists(mediaId: string): Promise<boolean> {
  return (
    (await env.DB.prepare('SELECT 1 FROM upload_sessions WHERE media_id = ?')
      .bind(mediaId)
      .first()) !== null
  )
}

interface DirectObjectOptions {
  originalContentType?: string
  displayBytes?: Uint8Array
  displayContentType?: string
  thumbBytes?: Uint8Array
  thumbContentType?: string
}

/** Seed the three upload objects directly, bypassing proxy validation like a direct-to-R2 client can. */
async function putDirectObjects(
  mediaId: string,
  originalBytes: Uint8Array,
  options: DirectObjectOptions = {},
): Promise<void> {
  const keys = mediaKeys(GROUPS.alpha.id, mediaId, 'jpg')
  await Promise.all([
    env.MEDIA_BUCKET.put(keys.original, originalBytes, {
      httpMetadata: { contentType: options.originalContentType ?? 'image/jpeg' },
    }),
    env.MEDIA_BUCKET.put(keys.display, options.displayBytes ?? encode('display'), {
      httpMetadata: { contentType: options.displayContentType ?? 'image/jpeg' },
    }),
    env.MEDIA_BUCKET.put(keys.thumb, options.thumbBytes ?? encode('thumb'), {
      httpMetadata: { contentType: options.thumbContentType ?? 'image/jpeg' },
    }),
  ])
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

    const payload = encode('special group original bytes')
    const presign = await createPresign(USERS.alice.email, groupId, {
      originalSizeBytes: payload.byteLength,
    })
    const encodedGroupId = encodeURIComponent(groupId)
    expect(presign.uploads.original.url).toBe(
      `/api/upload-proxy/${encodedGroupId}/${presign.mediaId}/original.jpg`,
    )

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

  it('rejects proxy writes that have no pending upload session', async () => {
    const response = await apiFetch(
      `/api/upload-proxy/${GROUPS.alpha.id}/${crypto.randomUUID()}/original.jpg`,
      {
        method: 'PUT',
        email: USERS.alice.email,
        headers: { 'content-type': 'image/jpeg', 'content-length': '1' },
        body: encode('x'),
      },
    )

    await expectApiError(response, 404, 'upload_session_not_found')
  })

  it("forbids another group member from writing to the uploader's pending session", async () => {
    const original = encode('alice original')
    const presign = await createPresign(USERS.alice.email, GROUPS.alpha.id, {
      originalSizeBytes: original.byteLength,
    })

    const response = await putUploadTarget(presign.uploads.original, original, USERS.bob.email)

    await expectApiError(response, 403, 'forbidden')
  })

  it('rejects a well-shaped file name that does not match the session keys', async () => {
    const original = encode('jpg original')
    const presign = await createPresign(USERS.alice.email, GROUPS.alpha.id, {
      originalSizeBytes: original.byteLength,
    })

    const response = await apiFetch(
      `/api/upload-proxy/${GROUPS.alpha.id}/${presign.mediaId}/original.png`,
      {
        method: 'PUT',
        email: USERS.alice.email,
        headers: { 'content-type': 'image/png', 'content-length': '1' },
        body: encode('x'),
      },
    )

    await expectApiError(response, 400, 'bad_request')
  })

  it('rejects a proxied object whose content type does not match its target', async () => {
    const original = encode('jpeg original')
    const presign = await createPresign(USERS.alice.email, GROUPS.alpha.id, {
      originalSizeBytes: original.byteLength,
    })

    const response = await apiFetch(presign.uploads.original.url, {
      method: 'PUT',
      email: USERS.alice.email,
      headers: { 'content-type': 'image/png', 'content-length': String(original.byteLength) },
      body: original,
    })

    await expectApiError(response, 415, 'unsupported_media_type')
  })

  it('rejects a proxied original whose byte length differs from the presign claim', async () => {
    const presign = await createPresign()

    const response = await putUploadTarget(
      presign.uploads.original,
      encode('not thirty-two bytes'),
      USERS.alice.email,
    )

    await expectApiError(response, 400, 'upload_size_mismatch')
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
    const original = encode('original bytes')
    const display = encode('display bytes')
    const presign = await createPresign(USERS.alice.email, GROUPS.alpha.id, {
      originalSizeBytes: original.byteLength,
    })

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

  it('rejects finalize for an unknown or already-reconciled upload session', async () => {
    const response = await apiJson('/api/media', {
      method: 'POST',
      email: USERS.alice.email,
      body: finalizeBody(crypto.randomUUID()),
    })

    await expectApiError(response, 404, 'upload_session_not_found')
  })

  it('rejects finalize fields that do not match the presign allocation', async () => {
    const presign = await createPresign()

    const response = await apiJson('/api/media', {
      method: 'POST',
      email: USERS.alice.email,
      body: finalizeBody(presign.mediaId, GROUPS.alpha.id, { originalExt: 'jpeg' }),
    })

    await expectApiError(response, 400, 'upload_session_mismatch')
  })

  it("rejects a pending-session finalize by another member without consuming the owner's session", async () => {
    const original = encode('owner original bytes')
    const presign = await createPresign(USERS.alice.email, GROUPS.alpha.id, {
      originalSizeBytes: original.byteLength,
    })
    for (const [target, payload] of [
      [presign.uploads.original, original],
      [presign.uploads.display, encode('display')],
      [presign.uploads.thumb, encode('thumb')],
    ] as const) {
      expect((await putUploadTarget(target, payload, USERS.alice.email)).status).toBe(200)
    }

    const body = finalizeBody(presign.mediaId)
    const otherMember = await apiJson('/api/media', {
      method: 'POST',
      email: USERS.bob.email,
      body,
    })
    await expectApiError(otherMember, 409, 'conflict')
    expect(await sessionExists(presign.mediaId)).toBe(true)

    const ownerFinalize = await apiJson('/api/media', {
      method: 'POST',
      email: USERS.alice.email,
      body,
    })
    expect(ownerFinalize.status).toBe(200)
  })

  it('rejects a claimed/actual original size mismatch measured in R2 and leaves the session correctable', async () => {
    const presign = await createPresign()
    const actualOriginal = encode('not the claimed size')
    expect(actualOriginal.byteLength).not.toBe(32)
    await putDirectObjects(presign.mediaId, actualOriginal)

    const response = await apiJson('/api/media', {
      method: 'POST',
      email: USERS.alice.email,
      body: finalizeBody(presign.mediaId),
    })

    await expectApiError(response, 400, 'upload_size_mismatch')
    expect(await sessionExists(presign.mediaId)).toBe(true)
    const keys = mediaKeys(GROUPS.alpha.id, presign.mediaId, 'jpg')
    expect(await env.MEDIA_BUCKET.head(keys.original)).not.toBeNull()
  })

  it.each([
    ['an empty display object', { displayBytes: new Uint8Array(0) }],
    ['a non-JPEG thumb object', { thumbContentType: 'image/png' }],
    ['an original object with the wrong content type', { originalContentType: 'image/png' }],
  ])('rejects invalid object heads at finalize: %s', async (_label, options) => {
    const original = encode('exactly sized original bytes')
    const presign = await createPresign(USERS.alice.email, GROUPS.alpha.id, {
      originalSizeBytes: original.byteLength,
    })
    await putDirectObjects(presign.mediaId, original, options)

    const response = await apiJson('/api/media', {
      method: 'POST',
      email: USERS.alice.email,
      body: finalizeBody(presign.mediaId),
    })

    await expectApiError(response, 400, 'upload_invalid')
    expect(await sessionExists(presign.mediaId)).toBe(true)
  })

  it('checks group membership before accepting a finalize', async () => {
    const payload = encode('bytes')
    const presign = await createPresign(USERS.alice.email, GROUPS.alpha.id, {
      originalSizeBytes: payload.byteLength,
    })
    for (const target of [
      presign.uploads.original,
      presign.uploads.display,
      presign.uploads.thumb,
    ]) {
      expect((await putUploadTarget(target, payload, USERS.alice.email)).status).toBe(200)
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
    // The impossible session is retired immediately rather than left for the TTL sweep.
    expect(await sessionExists(presign.mediaId)).toBe(false)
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
    const original = encode('the original bytes that R2 measures')
    const presign = await createPresign(USERS.alice.email, GROUPS.alpha.id, {
      originalSizeBytes: original.byteLength,
    })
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
