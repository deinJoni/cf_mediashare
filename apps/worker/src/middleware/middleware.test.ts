/**
 * Middleware behavior tests — Hono runs fine in plain Node, so these exercise
 * the real middleware chain end-to-end at the fetch() level, with only the
 * downstream route handlers stubbed. D1/R2-dependent routes are out of scope
 * here (they belong to the integration-test harness).
 */
import { describe, expect, it } from 'vitest'
import { Hono } from 'hono'
import type { AppBindings } from '../env.js'
import { accessMiddleware } from './access.js'
import { csrfMiddleware } from './csrf.js'
import { securityHeadersMiddleware } from './security-headers.js'

/** Mini app wired the same way as the real one, with a stub downstream. */
function testApp() {
  const app = new Hono<AppBindings>()
  app.use('/api/*', securityHeadersMiddleware, csrfMiddleware, accessMiddleware)
  app.all('/api/echo', (c) => c.json({ email: c.get('email') ?? null }))
  return app
}

const STUB_ENV = { DEV_STUB_ACCESS: 'true', DEV_STUB_EMAIL: 'alice@example.com' }

describe('accessMiddleware dev-stub runtime guard', () => {
  it('serves stub identities on loopback dev hosts', async () => {
    const res = await testApp().fetch(
      new Request('http://localhost:8787/api/echo'),
      STUB_ENV as never,
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ email: 'alice@example.com' })
  })

  it('serves stub identities on LAN hosts (phone testing workflow)', async () => {
    const res = await testApp().fetch(
      new Request('http://192.168.1.5:8787/api/echo'),
      STUB_ENV as never,
    )
    expect(res.status).toBe(200)
  })

  it('honors the X-Dev-Stub-Email per-request override on dev hosts', async () => {
    const res = await testApp().fetch(
      new Request('http://127.0.0.1:8787/api/echo', {
        headers: { 'x-dev-stub-email': 'Bob@Example.com' },
      }),
      STUB_ENV as never,
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ email: 'bob@example.com' })
  })

  it('fails closed and loud on internet-facing hosts', async () => {
    for (const url of [
      'https://cf-mediashare.account.workers.dev/api/echo',
      'https://photos.example.com/api/echo',
    ]) {
      const res = await testApp().fetch(new Request(url), STUB_ENV as never)
      expect(res.status).toBe(500)
      const body = (await res.json()) as { error: string }
      expect(body.error).toBe('dev_stub_in_production')
    }
  })

  it('does not activate stub mode when the var is unset', async () => {
    const res = await testApp().fetch(new Request('http://localhost:8787/api/echo'), {
      ACCESS_TEAM_DOMAIN: '',
      ACCESS_AUD: '',
    } as never)
    expect(res.status).toBe(401)
  })
})

describe('csrfMiddleware', () => {
  function postWith(headers: Record<string, string>, url = 'https://photos.example.com/api/echo') {
    return testApp().fetch(new Request(url, { method: 'POST', headers }), STUB_ENV as never)
  }

  it('passes same-origin mutations through the chain end-to-end', async () => {
    // Loopback host: the dev-stub guard passes too, so a 200 here proves the
    // mutation reaches the downstream handler through the whole chain.
    const res = await postWith(
      { 'sec-fetch-site': 'same-origin' },
      'http://localhost:8787/api/echo',
    )
    expect(res.status).toBe(200)
  })

  it('rejects cross-site mutations with 403 before auth runs', async () => {
    const res = await postWith({ 'sec-fetch-site': 'cross-site' })
    expect(res.status).toBe(403)
    const body = (await res.json()) as { error: string }
    expect(body.error).toBe('forbidden')
  })

  it('rejects same-site mutations as well', async () => {
    expect((await postWith({ 'sec-fetch-site': 'same-site' })).status).toBe(403)
  })

  it('rejects cross-origin Origin headers on mutations', async () => {
    expect((await postWith({ origin: 'https://evil.example.com' })).status).toBe(403)
    expect((await postWith({ origin: 'https://photos.example.com' })).status).not.toBe(403)
  })

  it('never blocks safe methods', async () => {
    // Even fetch metadata screaming "cross-site" must not matter for GET —
    // loopback host so the whole chain completes and the signal is a real 200.
    const res = await testApp().fetch(
      new Request('http://localhost:8787/api/echo', {
        method: 'GET',
        headers: { 'sec-fetch-site': 'cross-site' },
      }),
      STUB_ENV as never,
    )
    expect(res.status).toBe(200)
  })
})

describe('securityHeadersMiddleware', () => {
  it('sets nosniff and CORP on API responses', async () => {
    const res = await testApp().fetch(
      new Request('http://localhost:8787/api/echo'),
      STUB_ENV as never,
    )
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(res.headers.get('cross-origin-resource-policy')).toBe('same-origin')
  })

  it('applies even when an inner middleware short-circuits', async () => {
    const res = await testApp().fetch(
      new Request('http://localhost:8787/api/echo', {
        method: 'POST',
        headers: { 'sec-fetch-site': 'cross-site' },
      }),
      STUB_ENV as never,
    )
    expect(res.status).toBe(403)
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(res.headers.get('cross-origin-resource-policy')).toBe('same-origin')
  })
})
