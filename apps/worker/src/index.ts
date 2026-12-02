import { Hono } from 'hono'
import type { HealthResponse } from '@cf-mediashare/shared'
import type { AppBindings, Env } from './env.js'
import { apiError } from './lib/errors.js'
import { deploymentVersion } from './lib/version.js'
import { reconcileStorage } from './lib/reconcile.js'
import { handleMcpRequest, mcpRuntime } from './mcp/server.js'
import { accessMiddleware } from './middleware/access.js'
import { adminMiddleware } from './middleware/admin.js'
import { csrfMiddleware } from './middleware/csrf.js'
import { memberMiddleware } from './middleware/member.js'
import { securityHeadersMiddleware } from './middleware/security-headers.js'
import { adminRoutes } from './routes/admin.js'
import { archiveRoutes } from './routes/archive.js'
import { mediaRoutes } from './routes/media.js'
import { meRoutes } from './routes/me.js'
import { uploadRoutes } from './routes/uploads.js'

const app = new Hono<AppBindings>()

/**
 * Public liveness + deployment-stamp probe — used by smoke checks and uptime
 * monitors. It intentionally stays outside the member gate and exposes only
 * non-sensitive build identity (never member, media, account, or binding data).
 */
app.get('/api/health', (c) => {
  const body: HealthResponse = {
    ok: true,
    service: 'cf-mediashare',
    ...deploymentVersion(),
  }
  // Registered before the API-wide no-store middleware below, so pin the same
  // policy here: a cached health response would make rollback verification lie.
  c.header('cache-control', 'no-store')
  return c.json(body)
})

/**
 * Baseline hardening for every API response, innermost-first: security
 * headers wrap the whole chain so they apply to errors from any layer; CSRF
 * fetch-metadata rejection runs before auth so cross-site forgeries die
 * cheaply. Everything else under /api then requires a verified Access
 * identity (F1) that resolves to a seeded member (F2). Per-group
 * authorization happens inside each route, because D1 has no row-level
 * security and the Worker is the single enforcement point.
 */
app.use('/api/*', securityHeadersMiddleware, csrfMiddleware, accessMiddleware, memberMiddleware)

/**
 * The optional agent-facing MCP endpoint gets the same hardened chain as the
 * REST API: security headers, fetch-metadata CSRF rejection (non-browser MCP
 * clients send neither Sec-Fetch-Site nor Origin, so they pass; cross-site
 * browser posts die here), then the outer Access identity and D1 member
 * resolution. Managed OAuth is configured in Cloudflare Access itself; the
 * Worker still only verifies the forwarded Access JWT. The endpoint is hidden
 * unless explicitly enabled by the operator.
 */
app.use('/mcp', securityHeadersMiddleware, csrfMiddleware, accessMiddleware, memberMiddleware)

app.all('/mcp', async (c) => {
  if (c.env.MCP_ENABLED !== 'true') {
    return c.json(apiError('not_found'), 404)
  }
  const response = await handleMcpRequest(c.req.raw, mcpRuntime(c.env, c.get('user')))
  // MCP responses are personalized protocol messages. The MCP transport may
  // stream SSE, but it must never be edge-cached or reused across members.
  response.headers.set('cache-control', 'private, no-store')
  return response
})

/**
 * API JSON is personalized by membership state — mark it uncacheable so no
 * intermediary (browser, edge) can resurrect deleted rows or leak one member's
 * data to another. Routes that already chose a policy (the media serve path's
 * immutable derivative caching, the download's private TTL) keep theirs.
 */
app.use('/api/*', async (c, next) => {
  await next()
  if (!c.res.headers.has('cache-control')) {
    c.res.headers.set('cache-control', 'private, no-store')
  }
})

/** Admin surface (F2) — gated to operators on top of the member gate above. */
app.use('/api/admin/*', adminMiddleware)

app.route('/api', meRoutes)
app.route('/api', uploadRoutes)
app.route('/api', mediaRoutes)
app.route('/api', archiveRoutes)
app.route('/api', adminRoutes)

/** Unknown API paths get the JSON error envelope, never the SPA fallback. */
app.all('/api/*', (c) => c.json(apiError('not_found'), 404))

/** Uncaught errors stay inside the ApiError envelope contract. */
app.onError((err, c) => {
  console.error(err)
  return c.json(apiError('internal', 'Unexpected error'), 500)
})

/**
 * Everything else falls through to the built web app (static assets). The
 * `assets` config in wrangler.jsonc already routes non-`/api/*` paths to the
 * asset server with SPA fallback; this handler keeps the Worker correct even if
 * a request reaches it.
 */
app.all('*', (c) => c.env.ASSETS.fetch(c.req.raw))

/**
 * Module Worker entrypoint. `fetch` is the Hono API/assets pipeline; `scheduled`
 * runs the same reconciliation pass exposed to operators at POST /api/admin/reconcile.
 * The cron expression itself lives in wrangler.template.jsonc.
 */
const worker: ExportedHandler<Env> = {
  fetch: (request, env, executionCtx) => app.fetch(request, env, executionCtx),
  scheduled: (_controller, env, executionCtx) => {
    executionCtx.waitUntil(
      reconcileStorage(env)
        .then((report) => {
          console.log(`storage reconciliation complete: ${JSON.stringify(report)}`)
        })
        .catch((err) => {
          console.error('storage reconciliation failed', err)
        }),
    )
  },
}

export default worker
