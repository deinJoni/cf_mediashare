import { applyD1Migrations, reset } from 'cloudflare:test'
import { env, exports } from 'cloudflare:workers'
import { MediaSchema, PresignUploadResponseSchema } from '@cf-mediashare/shared'
import type {
  CreateMediaRequest,
  Media,
  PresignUploadRequest,
  UploadTarget,
} from '@cf-mediashare/shared'
import { afterEach, beforeEach, expect } from 'vitest'
import { mediaKeys } from '../src/lib/keys.js'

export const USERS = {
  admin: { id: 'user-admin', email: 'admin@example.com' },
  alice: { id: 'user-alice', email: 'alice@example.com' },
  bob: { id: 'user-bob', email: 'bob@example.com' },
  carol: { id: 'user-carol', email: 'carol@example.com' },
  outsider: { id: 'user-outsider', email: 'outsider@example.com' },
} as const

export const GROUPS = {
  alpha: { id: 'group-alpha', name: 'Alpha Family' },
  beta: { id: 'group-beta', name: 'Beta Friends' },
  empty: { id: 'group-empty', name: 'Empty Group' },
} as const

// Loopback base URL: the harness simulates a local dev server, and the
// dev-stub runtime guard (middleware/access.ts) deliberately fails closed on
// any publicly routable host — a non-loopback URL here would 500 every request.
const BASE_URL = 'http://localhost'

export interface ApiRequestInit extends Omit<RequestInit, 'headers' | 'body'> {
  email?: string
  headers?: HeadersInit
  body?: BodyInit | null
}

/** Dispatch an API request through the real Worker fetch pipeline. */
export async function apiFetch(path: string, init: ApiRequestInit = {}): Promise<Response> {
  const { email, headers: initHeaders, ...rest } = init
  const headers = new Headers(initHeaders)
  if (email !== undefined) {
    headers.set('X-Dev-Stub-Email', email)
  }
  const url = new URL(path, BASE_URL)
  return exports.default.fetch(new Request(url, { ...rest, headers }))
}

/** Convenience wrapper for JSON API calls. The caller still owns status assertions. */
export async function apiJson(
  path: string,
  init: Omit<ApiRequestInit, 'body'> & { body?: unknown } = {},
): Promise<Response> {
  const headers = new Headers(init.headers)
  let body: string | undefined
  if (init.body !== undefined) {
    headers.set('content-type', 'application/json')
    body = JSON.stringify(init.body)
  }
  return apiFetch(path, { ...init, headers, body })
}

/** Assert the standard API error envelope. */
export async function expectApiError(
  response: Response,
  status: number,
  error: string,
): Promise<void> {
  expect(response.status).toBe(status)
  await expect(response.json()).resolves.toMatchObject({ error })
}

async function seedMembers(): Promise<void> {
  await env.DB.batch([
    env.DB.prepare('INSERT INTO users (id, email, is_admin) VALUES (?, ?, ?)').bind(
      USERS.admin.id,
      USERS.admin.email,
      1,
    ),
    env.DB.prepare('INSERT INTO users (id, email, is_admin) VALUES (?, ?, ?)').bind(
      USERS.alice.id,
      USERS.alice.email,
      0,
    ),
    env.DB.prepare('INSERT INTO users (id, email, is_admin) VALUES (?, ?, ?)').bind(
      USERS.bob.id,
      USERS.bob.email,
      0,
    ),
    env.DB.prepare('INSERT INTO users (id, email, is_admin) VALUES (?, ?, ?)').bind(
      USERS.carol.id,
      USERS.carol.email,
      0,
    ),
    env.DB.prepare('INSERT INTO users (id, email, is_admin) VALUES (?, ?, ?)').bind(
      USERS.outsider.id,
      USERS.outsider.email,
      0,
    ),
    env.DB.prepare('INSERT INTO groups (id, name) VALUES (?, ?)').bind(
      GROUPS.alpha.id,
      GROUPS.alpha.name,
    ),
    env.DB.prepare('INSERT INTO groups (id, name) VALUES (?, ?)').bind(
      GROUPS.beta.id,
      GROUPS.beta.name,
    ),
    env.DB.prepare('INSERT INTO groups (id, name) VALUES (?, ?)').bind(
      GROUPS.empty.id,
      GROUPS.empty.name,
    ),
    env.DB.prepare('INSERT INTO memberships (user_id, group_id) VALUES (?, ?)').bind(
      USERS.alice.id,
      GROUPS.alpha.id,
    ),
    env.DB.prepare('INSERT INTO memberships (user_id, group_id) VALUES (?, ?)').bind(
      USERS.bob.id,
      GROUPS.alpha.id,
    ),
    env.DB.prepare('INSERT INTO memberships (user_id, group_id) VALUES (?, ?)').bind(
      USERS.carol.id,
      GROUPS.beta.id,
    ),
  ])
}

function bytes(value: string): Uint8Array {
  return new TextEncoder().encode(value)
}

export interface SeededMedia {
  id: string
  groupId: string
  uploaderId: string
  keys: { original: string; display: string; thumb: string }
  originalBytes: Uint8Array
  displayBytes: Uint8Array
  thumbBytes: Uint8Array
  fileName: string
  contentType: string
  sizeBytes: number
  createdAt: string
}

export interface SeedMediaOptions {
  id?: string
  groupId?: string
  uploaderId?: string
  kind?: 'photo' | 'video'
  originalExt?: string
  fileName?: string
  contentType?: string
  width?: number | null
  height?: number | null
  duration?: number | null
  caption?: string | null
  originalBytes?: Uint8Array
  displayBytes?: Uint8Array
  thumbBytes?: Uint8Array
  createdAt?: string
}

/** Seed a complete media row plus its three backing R2 objects. */
export async function seedMedia(options: SeedMediaOptions = {}): Promise<SeededMedia> {
  const id = options.id ?? crypto.randomUUID()
  const groupId = options.groupId ?? GROUPS.alpha.id
  const uploaderId = options.uploaderId ?? USERS.alice.id
  const originalExt = options.originalExt ?? 'jpg'
  const fileName = options.fileName ?? `photo-${id}.jpg`
  const contentType = options.contentType ?? 'image/jpeg'
  const createdAt = options.createdAt ?? new Date().toISOString()
  const originalBytes = options.originalBytes ?? bytes(`original bytes for ${id}`)
  const displayBytes = options.displayBytes ?? bytes(`display bytes for ${id}`)
  const thumbBytes = options.thumbBytes ?? bytes(`thumb bytes for ${id}`)
  const keys = mediaKeys(groupId, id, originalExt)

  await Promise.all([
    env.MEDIA_BUCKET.put(keys.original, originalBytes, {
      httpMetadata: { contentType },
    }),
    env.MEDIA_BUCKET.put(keys.display, displayBytes, {
      httpMetadata: { contentType: 'image/jpeg' },
    }),
    env.MEDIA_BUCKET.put(keys.thumb, thumbBytes, {
      httpMetadata: { contentType: 'image/jpeg' },
    }),
  ])

  await env.DB.prepare(
    `INSERT INTO media (
       id, group_id, uploader_id, kind,
       r2_key_original, r2_key_display, r2_key_thumb,
       width, height, duration, caption,
       file_name, content_type, size_bytes, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      id,
      groupId,
      uploaderId,
      options.kind ?? 'photo',
      keys.original,
      keys.display,
      keys.thumb,
      options.width ?? 2,
      options.height ?? 2,
      options.duration ?? null,
      options.caption ?? null,
      fileName,
      contentType,
      originalBytes.byteLength,
      createdAt,
    )
    .run()

  return {
    id,
    groupId,
    uploaderId,
    keys,
    originalBytes,
    displayBytes,
    thumbBytes,
    fileName,
    contentType,
    sizeBytes: originalBytes.byteLength,
    createdAt,
  }
}

export function validPresignRequest(
  groupId: string = GROUPS.alpha.id,
  overrides: Partial<PresignUploadRequest> = {},
): PresignUploadRequest {
  return {
    groupId,
    kind: 'photo',
    originalContentType: 'image/jpeg',
    originalExt: 'jpg',
    originalSizeBytes: 32,
    ...overrides,
  }
}

/** PUT bytes to one opaque upload target returned by presign. */
export async function putUploadTarget(
  target: UploadTarget,
  payload: Uint8Array,
  email: string,
): Promise<Response> {
  const headers = new Headers(target.headers)
  headers.set('content-length', String(payload.byteLength))
  return apiFetch(target.url, {
    method: target.method,
    email,
    headers,
    body: payload,
  })
}

export interface UploadPhotoOptions {
  presign?: Partial<PresignUploadRequest>
  finalize?: Partial<CreateMediaRequest>
  originalBytes?: Uint8Array
  displayBytes?: Uint8Array
  thumbBytes?: Uint8Array
}

/**
 * Drive the real presign → PUT all three objects → finalize flow and return the
 * finalized wire media object. Individual tests use the lower-level helpers
 * when they need to interrupt or mutate the flow.
 */
export async function uploadPhoto(
  email: string = USERS.alice.email,
  groupId: string = GROUPS.alpha.id,
  options: UploadPhotoOptions = {},
): Promise<Media> {
  const originalBytes = options.originalBytes ?? bytes('tiny original jpeg payload')
  const displayBytes = options.displayBytes ?? bytes('tiny display jpeg payload')
  const thumbBytes = options.thumbBytes ?? bytes('tiny thumb jpeg payload')

  const presignResponse = await apiJson('/api/uploads/presign', {
    method: 'POST',
    email,
    body: validPresignRequest(groupId, {
      originalSizeBytes: originalBytes.byteLength,
      ...options.presign,
    }),
  })
  expect(presignResponse.status).toBe(200)
  const presign = PresignUploadResponseSchema.parse(await presignResponse.json())

  for (const [target, payload] of [
    [presign.uploads.original, originalBytes],
    [presign.uploads.display, displayBytes],
    [presign.uploads.thumb, thumbBytes],
  ] as const) {
    const putResponse = await putUploadTarget(target, payload, email)
    expect(putResponse.status).toBe(200)
  }

  const finalizeBody: CreateMediaRequest = {
    mediaId: presign.mediaId,
    groupId,
    kind: 'photo',
    originalExt: 'jpg',
    originalContentType: 'image/jpeg',
    fileName: 'integration-upload.jpg',
    width: 4,
    height: 3,
    duration: null,
    caption: null,
    ...options.finalize,
  }
  const finalizeResponse = await apiJson('/api/media', {
    method: 'POST',
    email,
    body: finalizeBody,
  })
  expect(finalizeResponse.status).toBe(200)
  return MediaSchema.parse(await finalizeResponse.json())
}

/**
 * Give every test a freshly migrated database, seeded membership matrix, and an
 * empty R2/cache. `reset()` drops D1 tables and migration history, so migrations
 * must be reapplied before each test rather than once per file.
 */
export function useIntegrationFixture(): void {
  beforeEach(async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
    await seedMembers()
  })

  afterEach(async () => {
    await reset()
  })
}
