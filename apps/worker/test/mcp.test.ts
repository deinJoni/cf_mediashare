import { env, exports } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'
import { expectApiError, GROUPS, seedMedia, USERS, useIntegrationFixture } from './helpers.js'

useIntegrationFixture()

let nextId = 1

/**
 * One JSON-RPC call through the real Worker fetch pipeline. The stateless MCP
 * endpoint answers each POST with a short SSE stream carrying exactly one
 * response message; parse its `data:` frame.
 */
interface RpcResult {
  [key: string]: unknown
  tools?: {
    name: string
    annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean }
  }[]
  resourceTemplates?: { uriTemplate: string }[]
  contents?: { uri: string; mimeType?: string; blob?: string }[]
  structuredContent?: unknown
  isError?: boolean
  content?: unknown
  serverInfo?: { name?: string }
}

async function mcpRpc(
  method: string,
  params: unknown,
  email: string = USERS.alice.email,
): Promise<{ result?: RpcResult; error?: { code: number; message: string } }> {
  const response = await exports.default.fetch(
    new Request('http://localhost/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        host: 'localhost',
        'x-dev-stub-email': email,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params }),
    }),
  )
  expect(response.status).toBe(200)
  const text = await response.text()
  const data = text
    .split('\n')
    .find((line) => line.startsWith('data: '))
    ?.slice('data: '.length)
  expect(data, `SSE data frame in ${JSON.stringify(text)}`).toBeTruthy()
  return JSON.parse(data!)
}

/** Initialize handshake + initialized notification, as a real client would open. */
async function mcpConnect(email: string = USERS.alice.email): Promise<void> {
  const init = await mcpRpc(
    'initialize',
    {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'raw-test', version: '0.0.0' },
    },
    email,
  )
  expect(init.result?.serverInfo?.name).toBe('cf-mediashare')

  // Notifications expect no response body — fire and drain.
  const note = await exports.default.fetch(
    new Request('http://localhost/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        host: 'localhost',
        'x-dev-stub-email': email,
      },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    }),
  )
  await note.text()
}

async function callTool(
  name: string,
  args: Record<string, unknown>,
  email?: string,
): Promise<RpcResult> {
  const response = await mcpRpc('tools/call', { name, arguments: args }, email)
  expect(response.error, JSON.stringify(response.error)).toBeUndefined()
  if (!response.result) throw new Error(`no result for ${name}`)
  return response.result
}

function initializeRequest(email: string, headers: Record<string, string> = {}): Request {
  return new Request('http://localhost/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      host: 'localhost',
      'x-dev-stub-email': email,
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'raw-test', version: '0.0.0' },
      },
    }),
  })
}

function smallBase64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
}

describe('MCP endpoint', () => {
  it('serves only the read-only annotated tool surface and one resource template', async () => {
    await mcpConnect()
    const tools = (await mcpRpc('tools/list', {})).result!.tools!
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      'mediashare_get_media',
      'mediashare_list_groups',
      'mediashare_list_media',
      'mediashare_whoami',
    ])
    for (const tool of tools) {
      expect(tool.annotations?.readOnlyHint).toBe(true)
      expect(tool.annotations?.destructiveHint).toBe(false)
      expect(tool.annotations?.idempotentHint).toBe(true)
    }

    const templates = (await mcpRpc('resources/templates/list', {})).result!.resourceTemplates!
    expect(templates).toHaveLength(1)
    expect(templates[0]?.uriTemplate).toBe('cf-mediashare://media/{mediaId}/{tier}')
  })

  it('returns the authenticated member identity, groups, and media without storage keys', async () => {
    const media = await seedMedia({ caption: 'alpha caption' })
    await mcpConnect()

    const whoami = await callTool('mediashare_whoami', {})
    expect(whoami.structuredContent).toMatchObject({
      user: { id: USERS.alice.id, email: USERS.alice.email, isAdmin: false },
      groups: [{ id: GROUPS.alpha.id, name: GROUPS.alpha.name }],
    })

    const list = await callTool('mediashare_list_media', { groupId: GROUPS.alpha.id, limit: 10 })
    expect(list.structuredContent).toMatchObject({
      items: [{ id: media.id, caption: 'alpha caption', uploaderEmail: USERS.alice.email }],
      nextCursor: null,
    })
    expect(JSON.stringify(list.structuredContent)).not.toContain('r2_key')

    const get = await callTool('mediashare_get_media', { mediaId: media.id })
    expect(get.structuredContent).toMatchObject({
      media: { id: media.id },
      resources: {
        thumb: `cf-mediashare://media/${media.id}/thumb`,
        display: `cf-mediashare://media/${media.id}/display`,
      },
    })
    const serialized = JSON.stringify(get.structuredContent)
    expect(serialized).not.toContain('/original')
    expect(serialized).not.toContain('/download')
    expect(serialized).not.toContain('r2_key')
  })

  it('hides groups and media outside the authenticated member\u2019s memberships', async () => {
    const privateMedia = await seedMedia({
      groupId: GROUPS.beta.id,
      uploaderId: USERS.carol.id,
      caption: 'beta only',
    })

    const crossGroup = await callTool(
      'mediashare_list_media',
      { groupId: GROUPS.beta.id },
      USERS.alice.email,
    )
    expect(crossGroup.isError).toBe(true)

    const crossMedia = await callTool(
      'mediashare_get_media',
      { mediaId: privateMedia.id },
      USERS.alice.email,
    )
    expect(crossMedia.isError).toBe(true)
    expect(JSON.stringify(crossMedia)).not.toContain(privateMedia.keys.original)

    const ownMedia = await callTool(
      'mediashare_get_media',
      { mediaId: privateMedia.id },
      USERS.carol.email,
    )
    expect(ownMedia.isError).not.toBe(true)
    expect(ownMedia.structuredContent).toMatchObject({ media: { id: privateMedia.id } })
  })

  it('reads derivative resources only after membership authorization', async () => {
    const own = await seedMedia()
    const foreign = await seedMedia({ groupId: GROUPS.beta.id, uploaderId: USERS.carol.id })

    const resource = (
      await mcpRpc('resources/read', { uri: `cf-mediashare://media/${own.id}/thumb` })
    ).result!
    expect(resource.contents).toHaveLength(1)
    expect(resource.contents![0]).toMatchObject({
      uri: `cf-mediashare://media/${own.id}/thumb`,
      mimeType: 'image/jpeg',
      blob: smallBase64(own.thumbBytes),
    })

    const denied = await mcpRpc('resources/read', {
      uri: `cf-mediashare://media/${foreign.id}/thumb`,
    })
    expect(denied.error?.message).toMatch(/not visible|not found/i)
  })

  it('rejects derivatives beyond the configured resource-byte cap', async () => {
    const media = await seedMedia()
    const original = env.MCP_MAX_RESOURCE_BYTES
    env.MCP_MAX_RESOURCE_BYTES = '2'
    try {
      const response = await mcpRpc('resources/read', {
        uri: `cf-mediashare://media/${media.id}/thumb`,
      })
      expect(response.error?.message).toMatch(/exceeding.*resource limit/i)
    } finally {
      env.MCP_MAX_RESOURCE_BYTES = original
    }
  })

  it('rejects malformed cursors as tool errors rather than internal failures', async () => {
    const result = await callTool('mediashare_list_media', {
      groupId: GROUPS.alpha.id,
      cursor: 'not-a-valid-cursor',
    })
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result.content)).toContain('Malformed cursor')
  })

  it('answers 404 with the endpoint disabled, 403 for non-members, and no-store always', async () => {
    const enabled = await exports.default.fetch(initializeRequest(USERS.alice.email))
    expect(enabled.status).not.toBe(404)
    expect(enabled.headers.get('cache-control')).toBe('private, no-store')
    await enabled.text()

    const original = env.MCP_ENABLED
    env.MCP_ENABLED = 'false'
    try {
      const disabled = await exports.default.fetch(initializeRequest(USERS.alice.email))
      expect(disabled.status).toBe(404)
      await disabled.text()
    } finally {
      env.MCP_ENABLED = original
    }

    const blocked = await exports.default.fetch(initializeRequest('nobody@example.com'))
    await expectApiError(blocked, 403, 'not_a_member')
  })

  it('rejects cross-site browser mutations through the CSRF middleware', async () => {
    const response = await exports.default.fetch(
      initializeRequest(USERS.alice.email, { 'sec-fetch-site': 'cross-site' }),
    )
    await expectApiError(response, 403, 'forbidden')
  })
})
