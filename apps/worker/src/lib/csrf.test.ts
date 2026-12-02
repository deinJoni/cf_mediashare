import { describe, expect, it } from 'vitest'
import { isMutationRequestAllowed } from './csrf.js'

const HOST = 'photos.example.com'

function facts(overrides: Partial<Parameters<typeof isMutationRequestAllowed>[0]>) {
  return {
    method: 'POST',
    secFetchSite: null,
    origin: null,
    requestHost: HOST,
    ...overrides,
  }
}

describe('isMutationRequestAllowed', () => {
  it('always allows safe methods, even cross-site', () => {
    for (const method of ['GET', 'HEAD', 'OPTIONS']) {
      expect(isMutationRequestAllowed(facts({ method, secFetchSite: 'cross-site' }))).toBe(true)
    }
  })

  it('allows same-origin and browser-UI mutations per fetch metadata', () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      expect(isMutationRequestAllowed(facts({ method, secFetchSite: 'same-origin' }))).toBe(true)
      expect(isMutationRequestAllowed(facts({ method, secFetchSite: 'none' }))).toBe(true)
    }
  })

  it('rejects cross-site and same-site mutations per fetch metadata', () => {
    expect(isMutationRequestAllowed(facts({ secFetchSite: 'cross-site' }))).toBe(false)
    // same-site is deliberate: the app is exactly one origin, so nothing
    // legitimate arrives same-site-but-cross-origin.
    expect(isMutationRequestAllowed(facts({ secFetchSite: 'same-site' }))).toBe(false)
  })

  it('fetch metadata takes precedence over Origin when both are present', () => {
    expect(
      isMutationRequestAllowed(facts({ secFetchSite: 'cross-site', origin: `https://${HOST}` })),
    ).toBe(false)
  })

  it('falls back to Origin host comparison when fetch metadata is absent', () => {
    expect(isMutationRequestAllowed(facts({ origin: `https://${HOST}` }))).toBe(true)
    expect(isMutationRequestAllowed(facts({ origin: 'https://evil.example.com' }))).toBe(false)
    expect(isMutationRequestAllowed(facts({ origin: `https://evil.${HOST}` }))).toBe(false)
    // The opaque origin is never legitimate for this app's mutations.
    expect(isMutationRequestAllowed(facts({ origin: 'null' }))).toBe(false)
    // Unparseable origins fail closed.
    expect(isMutationRequestAllowed(facts({ origin: ':::junk' }))).toBe(false)
  })

  it('matches origin host including port, not scheme', () => {
    expect(
      isMutationRequestAllowed(
        facts({ origin: 'http://localhost:8787', requestHost: 'localhost:8787' }),
      ),
    ).toBe(true)
    expect(
      isMutationRequestAllowed(
        facts({ origin: 'http://localhost:9999', requestHost: 'localhost:8787' }),
      ),
    ).toBe(false)
  })

  it('allows non-browser clients that send neither header', () => {
    // curl smoke checks and Access service tokens carry no fetch metadata
    // and no Origin; CSRF requires a browser, so this is not a hole.
    expect(isMutationRequestAllowed(facts({}))).toBe(true)
  })
})
