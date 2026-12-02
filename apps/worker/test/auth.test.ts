import { HealthResponseSchema, MeResponseSchema } from '@cf-mediashare/shared'
import { env } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'
import {
  apiFetch,
  apiJson,
  expectApiError,
  GROUPS,
  USERS,
  useIntegrationFixture,
  validPresignRequest,
} from './helpers.js'

useIntegrationFixture()

interface EndpointCase {
  name: string
  method: string
  path: string
  body?: unknown
}

describe('local dev-stub identity and the member gate', () => {
  it('serves the health probe publicly, without requiring an identity', async () => {
    const response = await apiFetch('/api/health')

    expect(response.status).toBe(200)
    const health = HealthResponseSchema.parse(await response.json())
    expect(health).toMatchObject({ ok: true, service: 'cf-mediashare' })
    expect(health.version).not.toBe('')
    expect(health.commit).not.toBe('')
    expect(response.headers.get('cache-control')).toBe('no-store')
  })

  it('uses DEV_STUB_EMAIL when no override header is present', async () => {
    const response = await apiFetch('/api/me')

    expect(response.status).toBe(200)
    const me = MeResponseSchema.parse(await response.json())
    expect(me.user).toEqual({ id: USERS.alice.id, email: USERS.alice.email, isAdmin: false })
    expect(me.groups).toEqual([{ id: GROUPS.alpha.id, name: GROUPS.alpha.name }])
    expect(response.headers.get('cache-control')).toBe('private, no-store')
  })

  it('switches identity per request with X-Dev-Stub-Email and lowercases it', async () => {
    const response = await apiFetch('/api/me', { email: 'BOB@EXAMPLE.COM' })

    expect(response.status).toBe(200)
    const me = MeResponseSchema.parse(await response.json())
    expect(me.user.email).toBe(USERS.bob.email)
  })

  it('resolves a legacy manually seeded mixed-case email row', async () => {
    await env.DB.prepare('INSERT INTO users (id, email, is_admin) VALUES (?, ?, ?)')
      .bind('user-legacy-mixed', 'MixedCase@Example.com', 0)
      .run()

    const response = await apiFetch('/api/me', { email: 'mixedcase@example.com' })

    expect(response.status).toBe(200)
    const me = MeResponseSchema.parse(await response.json())
    expect(me.user).toEqual({
      id: 'user-legacy-mixed',
      email: 'MixedCase@Example.com',
      isAdmin: false,
    })
  })

  it('prefers the canonical lowercase row if case-only duplicates already exist', async () => {
    await env.DB.batch([
      env.DB.prepare('INSERT INTO users (id, email, is_admin) VALUES (?, ?, ?)').bind(
        'user-legacy-duplicate',
        'CaseDupe@Example.com',
        0,
      ),
      env.DB.prepare('INSERT INTO users (id, email, is_admin) VALUES (?, ?, ?)').bind(
        'user-canonical-duplicate',
        'casedupe@example.com',
        0,
      ),
    ])

    const response = await apiFetch('/api/me', { email: 'casedupe@example.com' })

    expect(response.status).toBe(200)
    const me = MeResponseSchema.parse(await response.json())
    expect(me.user.id).toBe('user-canonical-duplicate')
  })

  it('accepts a seeded member with no groups but returns an empty group list', async () => {
    const response = await apiFetch('/api/me', { email: USERS.outsider.email })

    expect(response.status).toBe(200)
    const me = MeResponseSchema.parse(await response.json())
    expect(me.groups).toEqual([])
  })

  it('rejects a verified-looking identity that has no member row', async () => {
    const response = await apiFetch('/api/me', { email: 'nobody@example.com' })
    await expectApiError(response, 403, 'not_a_member')
  })
})

describe('explicit member-gate matrix', () => {
  const protectedEndpoints: EndpointCase[] = [
    { name: 'me', method: 'GET', path: '/api/me' },
    { name: 'gallery list', method: 'GET', path: `/api/groups/${GROUPS.alpha.id}/media` },
    {
      name: 'upload presign',
      method: 'POST',
      path: '/api/uploads/presign',
      body: validPresignRequest(),
    },
    { name: 'media finalize', method: 'POST', path: '/api/media', body: {} },
    {
      name: 'archive info',
      method: 'GET',
      path: `/api/groups/${GROUPS.alpha.id}/archive/info`,
    },
    { name: 'admin overview', method: 'GET', path: '/api/admin/overview' },
  ]

  for (const endpoint of protectedEndpoints) {
    it(`requires a member row before ${endpoint.name}`, async () => {
      const response = await apiJson(endpoint.path, {
        method: endpoint.method,
        email: 'not-a-member@example.com',
        body: endpoint.body,
      })

      await expectApiError(response, 403, 'not_a_member')
    })
  }
})

describe('explicit admin-gate matrix', () => {
  const adminEndpoints: EndpointCase[] = [
    { name: 'read overview', method: 'GET', path: '/api/admin/overview' },
    {
      name: 'invite user',
      method: 'POST',
      path: '/api/admin/users',
      body: { email: 'new@example.com' },
    },
    {
      name: 'promote user',
      method: 'PATCH',
      path: `/api/admin/users/${USERS.bob.id}`,
      body: { isAdmin: true },
    },
    {
      name: 'delete user',
      method: 'DELETE',
      path: `/api/admin/users/${USERS.bob.id}`,
    },
    {
      name: 'assign group',
      method: 'PUT',
      path: `/api/admin/users/${USERS.bob.id}/groups/${GROUPS.beta.id}`,
    },
    {
      name: 'unassign group',
      method: 'DELETE',
      path: `/api/admin/users/${USERS.bob.id}/groups/${GROUPS.alpha.id}`,
    },
    {
      name: 'create group',
      method: 'POST',
      path: '/api/admin/groups',
      body: { name: 'Matrix Group' },
    },
    {
      name: 'rename group',
      method: 'PATCH',
      path: `/api/admin/groups/${GROUPS.empty.id}`,
      body: { name: 'Renamed Group' },
    },
    {
      name: 'delete group',
      method: 'DELETE',
      path: `/api/admin/groups/${GROUPS.empty.id}`,
    },
    {
      name: 'run storage reconciliation',
      method: 'POST',
      path: '/api/admin/reconcile',
    },
  ]

  for (const endpoint of adminEndpoints) {
    it(`forbids an ordinary member from ${endpoint.name}`, async () => {
      const response = await apiJson(endpoint.path, {
        method: endpoint.method,
        email: USERS.alice.email,
        body: endpoint.body,
      })

      await expectApiError(response, 403, 'forbidden')
    })

    it(`allows an admin to ${endpoint.name}`, async () => {
      const response = await apiJson(endpoint.path, {
        method: endpoint.method,
        email: USERS.admin.email,
        body: endpoint.body,
      })

      expect(response.status).toBe(200)
    })
  }
})
