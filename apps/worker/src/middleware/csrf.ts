import type { MiddlewareHandler } from 'hono'
import type { AppBindings } from '../env.js'
import { apiError } from '../lib/errors.js'
import { isMutationRequestAllowed } from '../lib/csrf.js'

/**
 * Fetch-metadata/Origin enforcement for mutating requests — the deliberate
 * CSRF posture. Runs before the Access middleware so cross-site forgeries
 * are rejected cheaply, without a JWKS fetch or D1 lookup. The full decision
 * matrix and its rationale are documented in `lib/csrf.ts` and DEPLOY.md.
 */
export const csrfMiddleware: MiddlewareHandler<AppBindings> = async (c, next) => {
  const allowed = isMutationRequestAllowed({
    method: c.req.method,
    secFetchSite: c.req.header('sec-fetch-site') ?? null,
    origin: c.req.header('origin') ?? null,
    requestHost: new URL(c.req.url).host,
  })
  if (!allowed) {
    return c.json(apiError('forbidden', 'Cross-site request blocked'), 403)
  }
  return next()
}
