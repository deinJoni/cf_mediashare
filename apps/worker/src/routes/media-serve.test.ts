/**
 * Smoke tests for the media serve path (F5) — the heart of the caching and
 * conditional-request hardening. D1 and R2 are faked at their narrow object
 * surfaces (no miniflare); the middleware chain is the real one from
 * index.ts, so these exercise the exact header behavior a browser sees:
 * range streaming, 304/412 correctness, private cache semantics, and the
 * authorization-aware edge cache. The miniflare-backed integration harness
 * should re-verify these against real R2 semantics.
 */
import { beforeAll, describe, expect, it } from 'vitest'
import { Hono } from 'hono'
import type { AppBindings } from '../env.js'
import { accessMiddleware } from '../middleware/access.js'
import { csrfMiddleware } from '../middleware/csrf.js'
import { memberMiddleware } from '../middleware/member.js'
import { securityHeadersMiddleware } from '../middleware/security-headers.js'
import { mediaRoutes } from './media.js'

const USER = { id: 'user-1', email: 'alice@example.com', is_admin: 0 }
const GROUP_ID = 'group-1'
const MEDIA_ID = '11111111-2222-3333-4444-555555555555'
const UPLOADED = new Date('2024-06-01T12:00:00Z')
const BYTES = new Uint8Array(1000).map((_, i) => i % 251)

function mediaRow() {
  return {
    id: MEDIA_ID,
    group_id: GROUP_ID,
    uploader_id: USER.id,
    kind: 'video',
    r2_key_original: `${GROUP_ID}/${MEDIA_ID}/original.mp4`,
    r2_key_display: `${GROUP_ID}/${MEDIA_ID}/display.jpg`,
    r2_key_thumb: `${GROUP_ID}/${MEDIA_ID}/thumb.jpg`,
    width: 1920,
    height: 1080,
    duration: 12,
    caption: null,
    file_name: 'clip.mp4',
    content_type: 'video/mp4',
    size_bytes: BYTES.byteLength,
    created_at: UPLOADED.toISOString(),
  }
}

/** Minimal D1 fake: pattern-matches the exact queries the serve path issues. */
function fakeDb() {
  return {
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          const normalized = sql.replace(/\s+/g, ' ')
          return {
            async first() {
              if (normalized.includes('FROM users WHERE lower(email) = ?')) {
                return args[0] === USER.email ? { ...USER } : null
              }
              if (normalized.includes('FROM memberships')) {
                return args[0] === USER.id && args[1] === GROUP_ID ? { '1': 1 } : null
              }
              if (normalized.includes('WHERE m.id = ?')) {
                return args[0] === MEDIA_ID ? mediaRow() : null
              }
              return null
            },
            async all() {
              return { results: [] }
            },
            async run() {
              return { success: true }
            },
          }
        },
      }
    },
  } as unknown as D1Database
}

interface StoredObject {
  bytes: Uint8Array
  etag: string
  uploaded: Date
}

/** Minimal R2 fake honoring single ranges the way production R2 reports them. */
function fakeBucket(contents: Record<string, StoredObject>) {
  const calls = { head: 0, get: 0 }
  const meta = (key: string, stored: StoredObject) => ({
    key,
    size: stored.bytes.byteLength,
    etag: stored.etag.replaceAll('"', ''),
    httpEtag: stored.etag,
    uploaded: stored.uploaded,
  })
  const bucket = {
    calls,
    async head(key: string) {
      calls.head += 1
      const stored = contents[key]
      return stored ? meta(key, stored) : null
    },
    async get(key: string, options?: { range?: Headers }) {
      calls.get += 1
      const stored = contents[key]
      if (!stored) return null
      const size = stored.bytes.byteLength
      let offset = 0
      let length = size
      let ranged = false
      const rangeHeader = options?.range?.get('range')
      if (rangeHeader) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader)
        if (match) {
          ranged = true
          if (match[1] === '') {
            // suffix form: last N bytes
            length = Math.min(Number(match[2]), size)
            offset = size - length
          } else {
            offset = Number(match[1])
            if (offset >= size) throw new Error('range not satisfiable')
            const end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1)
            length = end - offset + 1
          }
        }
      }
      return {
        ...meta(key, stored),
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(stored.bytes.slice(offset, offset + length))
            controller.close()
          },
        }),
        ...(ranged ? { range: { offset, length } } : {}),
      }
    },
  }
  return bucket as unknown as R2Bucket & { calls: typeof calls }
}

/** Map-backed Cache API fake; the worker address it through the `caches` global. */
function fakeCache() {
  const store = new Map<string, Response>()
  return {
    async match(key: Request) {
      const hit = store.get(key.url)
      return hit?.clone()
    },
    async put(key: Request, response: Response) {
      store.set(key.url, response.clone())
    },
    store,
  }
}

function makeApp() {
  const app = new Hono<AppBindings>()
  app.use('/api/*', securityHeadersMiddleware, csrfMiddleware, accessMiddleware, memberMiddleware)
  app.route('/api', mediaRoutes)
  return app
}

const DISPLAY_KEY = `${GROUP_ID}/${MEDIA_ID}/display.jpg`

function envWith(bucket: R2Bucket) {
  return {
    DB: fakeDb(),
    MEDIA_BUCKET: bucket,
    DEV_STUB_ACCESS: 'true',
    DEV_STUB_EMAIL: USER.email,
  }
}

function ctx() {
  const pending: Promise<unknown>[] = []
  return {
    pending,
    ctx: {
      waitUntil(promise: Promise<unknown>) {
        pending.push(promise)
      },
      passThroughOnException() {},
    },
  }
}

async function serve(
  app: Hono<AppBindings>,
  bucket: R2Bucket,
  path: string,
  headers?: Record<string, string>,
): Promise<Response> {
  const { pending, ctx: executionCtx } = ctx()
  const response = await app.fetch(
    new Request(`http://localhost:8787${path}`, { headers }),
    envWith(bucket) as never,
    executionCtx as never,
  )
  // Flush waitUntil work (edge-cache writes) before returning: with the real
  // async Cache API the put is genuinely in-flight otherwise, and cache-hit
  // assertions would race it.
  await Promise.all(pending)
  return response
}

function objects(): Record<string, StoredObject> {
  return {
    [`${GROUP_ID}/${MEDIA_ID}/original.mp4`]: {
      bytes: BYTES,
      etag: '"original-etag"',
      uploaded: UPLOADED,
    },
    [DISPLAY_KEY]: { bytes: BYTES, etag: '"display-etag"', uploaded: UPLOADED },
    [`${GROUP_ID}/${MEDIA_ID}/thumb.jpg`]: {
      bytes: BYTES,
      etag: '"thumb-etag"',
      uploaded: UPLOADED,
    },
  }
}

beforeAll(() => {
  // Inside the workerd pool (vitest-pool-workers) the real Cache API exists
  // and is used as-is — the tests then exercise genuine cache semantics. The
  // fake is only a fallback for running this file in plain Node.
  if (typeof caches === 'undefined') {
    const cache = fakeCache()
    Object.defineProperty(globalThis, 'caches', { value: { default: cache }, configurable: true })
  }
})

describe('media serve path', () => {
  it('streams derivatives with private-immutable caching and security headers', async () => {
    const bucket = fakeBucket(objects())
    const res = await serve(makeApp(), bucket, `/api/media/${MEDIA_ID}/display`)
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('private, max-age=31536000, immutable')
    expect(res.headers.get('content-type')).toBe('image/jpeg')
    expect(res.headers.get('etag')).toBe('"display-etag"')
    expect(res.headers.get('last-modified')).toBe(UPLOADED.toUTCString())
    expect(res.headers.get('accept-ranges')).toBe('bytes')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(res.headers.get('cross-origin-resource-policy')).toBe('same-origin')
    expect(res.headers.get('content-length')).toBe(String(BYTES.byteLength))
    expect((await res.arrayBuffer()).byteLength).toBe(BYTES.byteLength)
  })

  it('keeps originals on the shorter private policy with their own content type', async () => {
    const bucket = fakeBucket(objects())
    const res = await serve(makeApp(), bucket, `/api/media/${MEDIA_ID}/original`)
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('private, max-age=3600')
    expect(res.headers.get('content-type')).toBe('video/mp4')
  })

  it('serves 206 partial content for range requests — video seeking keeps working', async () => {
    const bucket = fakeBucket(objects())
    const res = await serve(makeApp(), bucket, `/api/media/${MEDIA_ID}/original`, {
      range: 'bytes=0-99',
    })
    expect(res.status).toBe(206)
    expect(res.headers.get('content-range')).toBe(`bytes 0-99/${BYTES.byteLength}`)
    expect(res.headers.get('content-length')).toBe('100')
    expect((await res.arrayBuffer()).byteLength).toBe(100)
  })

  it('answers 304 — not 200 — when If-None-Match matches', async () => {
    const bucket = fakeBucket(objects())
    const res = await serve(makeApp(), bucket, `/api/media/${MEDIA_ID}/display`, {
      'if-none-match': '"display-etag"',
    })
    expect(res.status).toBe(304)
    expect(res.headers.get('etag')).toBe('"display-etag"')
    expect(res.headers.get('cache-control')).toBe('private, max-age=31536000, immutable')
    expect((await res.arrayBuffer()).byteLength).toBe(0)
    // The precondition short-circuits before any body transfer: head only.
    expect(bucket.calls.head).toBe(1)
    expect(bucket.calls.get).toBe(0)
  })

  it('answers 412 — not 304 — when If-Match fails', async () => {
    const bucket = fakeBucket(objects())
    const res = await serve(makeApp(), bucket, `/api/media/${MEDIA_ID}/display`, {
      'if-match': '"some-other-etag"',
    })
    expect(res.status).toBe(412)
    expect((await res.json()) as { error: string }).toEqual({ error: 'precondition_failed' })
  })

  it('proceeds with the body when If-None-Match does not match', async () => {
    const bucket = fakeBucket(objects())
    const res = await serve(makeApp(), bucket, `/api/media/${MEDIA_ID}/display`, {
      'if-none-match': '"stale-etag"',
    })
    expect(res.status).toBe(200)
  })

  it('honors Range when If-Range matches, ignores it when it does not', async () => {
    const bucket = fakeBucket(objects())
    const matching = await serve(makeApp(), bucket, `/api/media/${MEDIA_ID}/original`, {
      range: 'bytes=0-99',
      'if-range': '"original-etag"',
    })
    expect(matching.status).toBe(206)

    const mismatching = await serve(makeApp(), bucket, `/api/media/${MEDIA_ID}/original`, {
      range: 'bytes=0-99',
      'if-range': '"changed-etag"',
    })
    expect(mismatching.status).toBe(200)
    expect(mismatching.headers.get('content-length')).toBe(String(BYTES.byteLength))
  })

  it('answers 304 for If-Modified-Since at or after the upload time', async () => {
    const bucket = fakeBucket(objects())
    const res = await serve(makeApp(), bucket, `/api/media/${MEDIA_ID}/display`, {
      'if-modified-since': UPLOADED.toUTCString(),
    })
    expect(res.status).toBe(304)
  })

  it('serves derivative cache hits without touching R2 again', async () => {
    const bucket = fakeBucket(objects())
    const app = makeApp()
    const first = await serve(app, bucket, `/api/media/${MEDIA_ID}/thumb`)
    expect(first.status).toBe(200)
    const getsAfterFirst = bucket.calls.get

    const second = await serve(app, bucket, `/api/media/${MEDIA_ID}/thumb`)
    expect(second.status).toBe(200)
    expect(bucket.calls.get).toBe(getsAfterFirst)
    // Client-facing cache-control is the private policy on hits and misses alike.
    expect(second.headers.get('cache-control')).toBe('private, max-age=31536000, immutable')
    expect((await second.arrayBuffer()).byteLength).toBe(BYTES.byteLength)
  })

  it('bypasses the edge cache for conditional requests so revalidation stays correct', async () => {
    const bucket = fakeBucket(objects())
    const app = makeApp()
    await serve(app, bucket, `/api/media/${MEDIA_ID}/thumb`) // warm the cache
    const res = await serve(app, bucket, `/api/media/${MEDIA_ID}/thumb`, {
      'if-none-match': '"thumb-etag"',
    })
    expect(res.status).toBe(304)
  })

  it('range requests never consult the edge cache', async () => {
    const bucket = fakeBucket(objects())
    const app = makeApp()
    await serve(app, bucket, `/api/media/${MEDIA_ID}/thumb`) // warm the cache
    const res = await serve(app, bucket, `/api/media/${MEDIA_ID}/thumb`, {
      range: 'bytes=0-9',
    })
    expect(res.status).toBe(206)
  })

  it('answers 416 for unsatisfiable ranges', async () => {
    const bucket = fakeBucket(objects())
    const res = await serve(makeApp(), bucket, `/api/media/${MEDIA_ID}/original`, {
      range: `bytes=${BYTES.byteLength + 100}-`,
    })
    expect(res.status).toBe(416)
  })
})
