/**
 * CSRF / cross-origin posture for mutating API requests (pure decision logic;
 * the middleware wrapper lives in `middleware/csrf.ts`).
 *
 * Why this is needed even behind Cloudflare Access:
 *
 * - Access authenticates browsers with the `CF_Authorization` cookie. Its
 *   SameSite attribute is operator-configurable in the Access application
 *   (and defaults have shifted over the years), so the deployment cannot rely
 *   on the cookie never being attached to cross-site requests.
 * - All mutating endpoints parse JSON bodies, but `text/plain` form posts can
 *   carry syntactically valid JSON without triggering a CORS preflight, and
 *   the server parses the body regardless of the declared Content-Type — so
 *   "JSON-only" is not, by itself, a CSRF defense.
 * - No CORS headers are ever emitted, so cross-origin `fetch` mutations are
 *   preflight-blocked in conforming browsers. What remains is the simple-
 *   request surface (form posts, navigations), which fetch metadata closes.
 *
 * Policy for unsafe methods (POST/PUT/PATCH/DELETE):
 *
 *   1. `Sec-Fetch-Site` present → require `same-origin` or `none`. `none` is
 *      browser-UI-initiated (typed URL, bookmark) and cannot be produced by
 *      a website; `cross-site` and `same-site` are rejected. Same-site is
 *      rejected deliberately: the app is exactly one origin, so a same-site
 *      but cross-origin mutation is never legitimate, and sibling-hostile
 *      content is precisely what a CSRF check should stop.
 *   2. Otherwise, when `Origin` is present → its host must match the request
 *      host. The opaque origin `null` never legitimately occurs for this
 *      app's own mutations and is rejected.
 *   3. Neither header present → allow. Non-browser clients (curl smoke
 *      checks, Access service tokens) send neither, and every browser since
 *      ~2020 sends at least one of them on mutations — CSRF requires a
 *      browser, so this fallback does not open a hole.
 */

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

export interface CsrfFacts {
  method: string
  /** Raw `Sec-Fetch-Site` header value, or null when absent. */
  secFetchSite: string | null
  /** Raw `Origin` header value, or null when absent. */
  origin: string | null
  /** Host (with port) the request was made to, i.e. `new URL(request.url).host`. */
  requestHost: string
}

export function isMutationRequestAllowed(facts: CsrfFacts): boolean {
  if (SAFE_METHODS.has(facts.method.toUpperCase())) return true

  if (facts.secFetchSite !== null) {
    const site = facts.secFetchSite.trim().toLowerCase()
    return site === 'same-origin' || site === 'none'
  }

  if (facts.origin !== null) {
    try {
      return new URL(facts.origin).host === facts.requestHost
    } catch {
      // "null" or any unparseable origin: never legitimate for this app.
      return false
    }
  }

  return true
}
