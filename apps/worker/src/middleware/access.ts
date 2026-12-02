import { createRemoteJWKSet, jwtVerify } from 'jose'
import type { MiddlewareHandler } from 'hono'
import type { AppBindings } from '../env.js'
import { apiError } from '../lib/errors.js'
import { isLocalDevHost } from '../lib/local-host.js'

/**
 * Cloudflare Access enforcement — the only gate (DEVELOPMENT.md, F1).
 *
 * Every protected request must carry a verifiable Access JWT in the
 * `Cf-Access-Jwt-Assertion` header. The verified member email is stashed on
 * the context for downstream group filtering.
 *
 * Local dev keeps the Phase-0 stub (DEV_STUB_ACCESS) so the slice runs without
 * Zero Trust configured; production verifies against the team's public keys.
 *
 * The stub is guarded in depth against accidental production activation:
 * deploy-time validation refuses any DEV_STUB_* var in wrangler.jsonc, and
 * the runtime check below fails closed whenever a stub-mode request arrives
 * on a non-loopback, publicly routable host — which real traffic through a
 * workers.dev or custom-domain hostname always is. See DEPLOY.md →
 * "Security model" for the threat model and the documented residual risk.
 */

/**
 * Remote JWKS fetchers, cached at module scope per team domain so the certs
 * endpoint is fetched once per isolate instead of once per request (jose
 * refreshes on its own when it sees an unknown kid / key rotation).
 */
const jwksByTeamDomain = new Map<string, ReturnType<typeof createRemoteJWKSet>>()

function jwksFor(teamDomain: string): ReturnType<typeof createRemoteJWKSet> {
  let jwks = jwksByTeamDomain.get(teamDomain)
  if (!jwks) {
    jwks = createRemoteJWKSet(new URL(`https://${teamDomain}/cdn-cgi/access/certs`))
    jwksByTeamDomain.set(teamDomain, jwks)
  }
  return jwks
}

export const accessMiddleware: MiddlewareHandler<AppBindings> = async (c, next) => {
  if (c.env.DEV_STUB_ACCESS === 'true') {
    // Runtime guard for the auth bypass: the stub is only meaningful for a
    // local dev server, so it refuses to authenticate anything arriving on a
    // publicly routable host. Fail closed and loud — a misconfigured deploy
    // must page the operator, never silently disable authentication.
    const hostname = new URL(c.req.url).hostname
    if (!isLocalDevHost(hostname)) {
      console.error(
        `DEV_STUB_ACCESS is active but the request host "${hostname}" is not a local dev host; refusing to bypass authentication`,
      )
      return c.json(
        apiError(
          'dev_stub_in_production',
          'DEV_STUB_ACCESS is active on an internet-facing deployment. Authentication is failing closed — remove the stub vars/secrets from this deployment.',
        ),
        500,
      )
    }
    // Stub mode only: an X-Dev-Stub-Email header lets local testing switch
    // identities per-request (e.g. to exercise the permission matrix) without
    // editing .dev.vars.
    const override = c.req.header('X-Dev-Stub-Email')
    c.set('email', (override || c.env.DEV_STUB_EMAIL || 'dev@example.com').toLowerCase())
    return next()
  }

  // Tolerate a pasted-in "https://team.cloudflareaccess.com" — we need the bare host.
  const teamDomain = c.env.ACCESS_TEAM_DOMAIN.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(
    /\/+$/,
    '',
  )
  if (!teamDomain || !c.env.ACCESS_AUD) {
    return c.json(
      apiError(
        'unauthorized',
        'ACCESS_TEAM_DOMAIN / ACCESS_AUD are not configured and DEV_STUB_ACCESS is off',
      ),
      401,
    )
  }

  const token = c.req.header('Cf-Access-Jwt-Assertion')
  if (!token) {
    return c.json(apiError('unauthorized', 'Missing Access JWT'), 401)
  }

  try {
    const { payload } = await jwtVerify(token, jwksFor(teamDomain), {
      issuer: `https://${teamDomain}`,
      audience: c.env.ACCESS_AUD,
    })
    const email = payload.email
    if (typeof email !== 'string' || email === '') {
      return c.json(apiError('unauthorized', 'Access JWT carries no email claim'), 401)
    }
    // Lowercased so membership lookups are case-insensitive on the seam.
    c.set('email', email.toLowerCase())
  } catch {
    return c.json(apiError('unauthorized', 'Invalid Access JWT'), 401)
  }

  return next()
}
