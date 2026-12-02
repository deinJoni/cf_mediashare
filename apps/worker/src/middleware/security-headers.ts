import type { MiddlewareHandler } from 'hono'
import type { AppBindings } from '../env.js'

/**
 * Baseline security headers for every `/api/*` response — JSON and media
 * bytes alike:
 *
 * - `X-Content-Type-Options: nosniff` — pins each response to its declared
 *   Content-Type. Media originals can only ever carry the photo/video MIME
 *   types on the upload allowlist (no HTML-capable types, no SVG), so a
 *   crafted upload can't be reinterpreted as active content when someone
 *   opens a tier URL directly. Playback is unaffected: the declared types
 *   are the correct ones, which is exactly what nosniff enforces.
 * - `Cross-Origin-Resource-Policy: same-origin` — media tier URLs are
 *   unguessable-but-not-secret bearer URLs inside a group. CORP keeps a
 *   copied URL from being embedded into a foreign page even in the edge case
 *   where the operator's Access cookie policy would attach credentials to
 *   cross-site subresource requests. Every legitimate consumer of these
 *   bytes — gallery, lightbox, video range streaming, downloads, the
 *   client-side zip — is same-origin, so this cannot break playback.
 *
 * The app shell (static assets) carries its own header set — including the
 * Content-Security-Policy — via `apps/web/public/_headers`, because asset
 * responses never pass through the Worker.
 */
export const securityHeadersMiddleware: MiddlewareHandler<AppBindings> = async (c, next) => {
  await next()
  if (!c.res.headers.has('x-content-type-options')) {
    c.res.headers.set('x-content-type-options', 'nosniff')
  }
  if (!c.res.headers.has('cross-origin-resource-policy')) {
    c.res.headers.set('cross-origin-resource-policy', 'same-origin')
  }
}
