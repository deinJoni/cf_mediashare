import {
  AdminGroupSchema,
  AdminOverviewResponseSchema,
  AdminUserSchema,
  CreateUserResponseSchema,
  DeleteUserResponseSchema,
} from '@cf-mediashare/shared'
import { env } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'
import { deleteUserIfNotLastAdmin } from '../src/lib/db.js'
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

async function countRows(sql: string, ...bindings: (string | number)[]): Promise<number> {
  const row = await env.DB.prepare(sql)
    .bind(...bindings)
    .first<{ c: number }>()
  return row?.c ?? 0
}

async function objectExists(key: string): Promise<boolean> {
  return (await env.MEDIA_BUCKET.head(key)) !== null
}

describe('admin overview and member/group management', () => {
  it('returns the complete member/group picture with Access sync disabled locally', async () => {
    const response = await apiFetch('/api/admin/overview', { email: USERS.admin.email })

    expect(response.status).toBe(200)
    const overview = AdminOverviewResponseSchema.parse(await response.json())
    expect(overview.users).toHaveLength(5)
    expect(overview.groups).toHaveLength(3)
    expect(overview.users.find((user) => user.id === USERS.admin.id)).toMatchObject({
      email: USERS.admin.email,
      isAdmin: true,
      inAccessList: null,
    })
    expect(overview.access).toMatchObject({ syncEnabled: false, listAvailable: false })
  })

  it('creates a canonicalized member, assigns groups, and reports disabled Access sync', async () => {
    const response = await apiJson('/api/admin/users', {
      method: 'POST',
      email: USERS.admin.email,
      body: { email: ' New.Person@EXAMPLE.COM ', groupIds: [GROUPS.alpha.id] },
    })

    expect(response.status).toBe(200)
    const created = CreateUserResponseSchema.parse(await response.json())
    expect(created.accessSync).toBe('disabled')
    expect(created.user).toMatchObject({
      email: 'new.person@example.com',
      isAdmin: false,
      groupIds: [GROUPS.alpha.id],
      mediaCount: 0,
      inAccessList: null,
    })

    const me = await apiFetch('/api/me', { email: 'new.person@example.com' })
    expect(me.status).toBe(200)
    await expect(me.json()).resolves.toMatchObject({
      groups: [{ id: GROUPS.alpha.id, name: GROUPS.alpha.name }],
    })

    const duplicate = await apiJson('/api/admin/users', {
      method: 'POST',
      email: USERS.admin.email,
      body: { email: 'NEW.PERSON@example.com' },
    })
    await expectApiError(duplicate, 409, 'conflict')
  })

  it('rejects an invite for an unknown group without creating the user', async () => {
    const response = await apiJson('/api/admin/users', {
      method: 'POST',
      email: USERS.admin.email,
      body: { email: 'unknown-groups@example.com', groupIds: ['missing-group'] },
    })

    await expectApiError(response, 400, 'bad_request')
    expect(
      await countRows(
        'SELECT COUNT(*) AS c FROM users WHERE email = ?',
        'unknown-groups@example.com',
      ),
    ).toBe(0)
  })

  it('creates and renames groups and applies membership assignments immediately', async () => {
    const createResponse = await apiJson('/api/admin/groups', {
      method: 'POST',
      email: USERS.admin.email,
      body: { name: 'Weekend' },
    })
    expect(createResponse.status).toBe(200)
    const createdGroup = AdminGroupSchema.parse(await createResponse.json())
    expect(createdGroup).toMatchObject({ name: 'Weekend', memberCount: 0, mediaCount: 0 })

    const renameResponse = await apiJson(`/api/admin/groups/${createdGroup.id}`, {
      method: 'PATCH',
      email: USERS.admin.email,
      body: { name: 'Weekend Trips' },
    })
    expect(renameResponse.status).toBe(200)
    const renamed = AdminGroupSchema.parse(await renameResponse.json())
    expect(renamed.name).toBe('Weekend Trips')

    const assignResponse = await apiFetch(
      `/api/admin/users/${USERS.outsider.id}/groups/${createdGroup.id}`,
      { method: 'PUT', email: USERS.admin.email },
    )
    expect(assignResponse.status).toBe(200)
    // Assignment is idempotent.
    expect(
      (
        await apiFetch(`/api/admin/users/${USERS.outsider.id}/groups/${createdGroup.id}`, {
          method: 'PUT',
          email: USERS.admin.email,
        })
      ).status,
    ).toBe(200)

    const memberMe = await apiFetch('/api/me', { email: USERS.outsider.email })
    await expect(memberMe.json()).resolves.toMatchObject({
      groups: [{ id: createdGroup.id, name: 'Weekend Trips' }],
    })

    const unassignResponse = await apiFetch(
      `/api/admin/users/${USERS.outsider.id}/groups/${createdGroup.id}`,
      { method: 'DELETE', email: USERS.admin.email },
    )
    expect(unassignResponse.status).toBe(200)
    const afterUnassign = await apiFetch('/api/me', { email: USERS.outsider.email })
    await expect(afterUnassign.json()).resolves.toMatchObject({ groups: [] })
  })
})

describe('admin privilege and last-admin guards', () => {
  it('refuses to demote the last admin, then permits demotion after a second admin exists', async () => {
    const lastAdminDemote = await apiJson(`/api/admin/users/${USERS.admin.id}`, {
      method: 'PATCH',
      email: USERS.admin.email,
      body: { isAdmin: false },
    })
    await expectApiError(lastAdminDemote, 409, 'last_admin')

    const promote = await apiJson(`/api/admin/users/${USERS.bob.id}`, {
      method: 'PATCH',
      email: USERS.admin.email,
      body: { isAdmin: true },
    })
    expect(promote.status).toBe(200)
    const promoted = AdminUserSchema.parse(await promote.json())
    expect(promoted.isAdmin).toBe(true)

    const demote = await apiJson(`/api/admin/users/${USERS.admin.id}`, {
      method: 'PATCH',
      email: USERS.admin.email,
      body: { isAdmin: false },
    })
    expect(demote.status).toBe(200)
    const demoted = AdminUserSchema.parse(await demote.json())
    expect(demoted.isAdmin).toBe(false)

    // The demoted member immediately loses access to the admin surface.
    await expectApiError(
      await apiFetch('/api/admin/overview', { email: USERS.admin.email }),
      403,
      'forbidden',
    )
    expect((await apiFetch('/api/admin/overview', { email: USERS.bob.email })).status).toBe(200)
  })

  it('refuses self-deletion before considering last-admin state', async () => {
    const response = await apiFetch(`/api/admin/users/${USERS.admin.id}`, {
      method: 'DELETE',
      email: USERS.admin.email,
    })

    await expectApiError(response, 409, 'self_delete')
  })

  it('keeps the atomic D1 delete guard on the sole remaining admin', async () => {
    // The route's self-delete guard normally fires first for the only possible
    // sole-admin target. Exercise the race-safe conditional DELETE primitive
    // directly so the last-admin invariant itself remains pinned down.
    await expect(deleteUserIfNotLastAdmin(env.DB, USERS.admin.id)).resolves.toBe(false)

    expect(await countRows('SELECT COUNT(*) AS c FROM users WHERE id = ?', USERS.admin.id)).toBe(1)
    expect(await countRows('SELECT COUNT(*) AS c FROM users WHERE is_admin = 1')).toBe(1)
  })
})

describe('admin delete cascades', () => {
  it('deleting a member removes their user row, memberships, media rows, and R2 objects only', async () => {
    const bobMedia = await seedMedia({ uploaderId: USERS.bob.id })
    const aliceMedia = await seedMedia({ uploaderId: USERS.alice.id })

    const response = await apiFetch(`/api/admin/users/${USERS.bob.id}`, {
      method: 'DELETE',
      email: USERS.admin.email,
    })

    expect(response.status).toBe(200)
    const deleted = DeleteUserResponseSchema.parse(await response.json())
    expect(deleted.accessSync).toBe('disabled')

    expect(await countRows('SELECT COUNT(*) AS c FROM users WHERE id = ?', USERS.bob.id)).toBe(0)
    expect(
      await countRows('SELECT COUNT(*) AS c FROM memberships WHERE user_id = ?', USERS.bob.id),
    ).toBe(0)
    expect(
      await countRows('SELECT COUNT(*) AS c FROM media WHERE uploader_id = ?', USERS.bob.id),
    ).toBe(0)
    for (const key of [bobMedia.keys.original, bobMedia.keys.display, bobMedia.keys.thumb]) {
      expect(await objectExists(key)).toBe(false)
    }

    // Other members and their uploads are outside the cascade.
    expect(await countRows('SELECT COUNT(*) AS c FROM media WHERE id = ?', aliceMedia.id)).toBe(1)
    expect(await objectExists(aliceMedia.keys.original)).toBe(true)

    // Deleting the D1 user row closes the member gate for that stubbed identity.
    await expectApiError(await apiFetch('/api/me', { email: USERS.bob.email }), 403, 'not_a_member')
  })

  it('deleting a group removes its memberships, media rows, and R2 objects while preserving other groups', async () => {
    const firstAlpha = await seedMedia({ uploaderId: USERS.alice.id })
    const secondAlpha = await seedMedia({ uploaderId: USERS.bob.id })
    const betaMedia = await seedMedia({
      groupId: GROUPS.beta.id,
      uploaderId: USERS.carol.id,
    })

    const response = await apiFetch(`/api/admin/groups/${GROUPS.alpha.id}`, {
      method: 'DELETE',
      email: USERS.admin.email,
    })

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ ok: true })
    expect(await countRows('SELECT COUNT(*) AS c FROM groups WHERE id = ?', GROUPS.alpha.id)).toBe(
      0,
    )
    expect(
      await countRows('SELECT COUNT(*) AS c FROM memberships WHERE group_id = ?', GROUPS.alpha.id),
    ).toBe(0)
    expect(
      await countRows('SELECT COUNT(*) AS c FROM media WHERE group_id = ?', GROUPS.alpha.id),
    ).toBe(0)
    for (const media of [firstAlpha, secondAlpha]) {
      for (const key of [media.keys.original, media.keys.display, media.keys.thumb]) {
        expect(await objectExists(key)).toBe(false)
      }
    }

    expect(await countRows('SELECT COUNT(*) AS c FROM groups WHERE id = ?', GROUPS.beta.id)).toBe(1)
    expect(await countRows('SELECT COUNT(*) AS c FROM media WHERE id = ?', betaMedia.id)).toBe(1)
    expect(await objectExists(betaMedia.keys.original)).toBe(true)
    expect(await countRows('SELECT COUNT(*) AS c FROM users')).toBe(5)
  })

  it('returns 404 for missing member/group delete targets', async () => {
    await expectApiError(
      await apiFetch('/api/admin/users/missing-user', {
        method: 'DELETE',
        email: USERS.admin.email,
      }),
      404,
      'not_found',
    )
    await expectApiError(
      await apiFetch('/api/admin/groups/missing-group', {
        method: 'DELETE',
        email: USERS.admin.email,
      }),
      404,
      'not_found',
    )
  })
})
