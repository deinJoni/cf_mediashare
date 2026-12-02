/**
 * RFC 9110 §13 conditional-request evaluation for the media serve path.
 *
 * The previous implementation handed every `If-*` header to R2's `onlyIf`
 * and flattened all failures into a 304 — wrong for `If-Match` /
 * `If-Unmodified-Since`, whose failure means 412 (Precondition Failed), and
 * it never implemented `If-Range` at all. This module owns the evaluation so
 * the status codes match the spec; §13.2.2 mandates the exact order encoded
 * in {@link evaluatePreconditions}.
 *
 * Validators are derived from R2 object metadata: `httpEtag` is a quoted
 * strong entity tag (no `W/` prefix ever occurs) and `uploaded` is the
 * modification time. Date comparisons truncate to whole seconds because
 * HTTP-date has second granularity.
 */

export interface ValidatorState {
  /** Quoted strong entity tag as served in the ETag header, e.g. `"9e10af…"`. */
  etag: string
  /** Last modification time truncated to HTTP-date granularity, in epoch seconds. */
  lastModifiedSeconds: number
}

export type PreconditionOutcome = 'proceed' | 'not_modified' | 'precondition_failed'

/** Header names that trigger the precondition evaluation path. */
export const PRECONDITION_HEADERS = [
  'if-match',
  'if-none-match',
  'if-modified-since',
  'if-unmodified-since',
] as const

/** Read a header list from either a Headers instance or a plain lookup. */
export interface HeaderLookup {
  get(name: string): string | null
}

/** Strong comparison (RFC 9110 §8.8.3.2): byte-identical, and neither weak. */
function strongEtagCompare(a: string, b: string): boolean {
  return a === b && !a.startsWith('W/') && !b.startsWith('W/')
}

/** Weak comparison: opaque tags compared with any `W/` prefixes ignored. */
function weakEtagCompare(a: string, b: string): boolean {
  const strip = (tag: string) => (tag.startsWith('W/') ? tag.slice(2) : tag)
  return strip(a) === strip(b)
}

/** Parse an entity-tag list header into trimmed members; empty list when malformed. */
function parseEtagList(value: string): string[] {
  return value
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
}

/** HTTP-date → epoch seconds, or null when unparseable (header then ignored, per RFC). */
function parseHttpDate(value: string): number | null {
  const ms = Date.parse(value)
  return Number.isNaN(ms) ? null : Math.floor(ms / 1000)
}

/**
 * Evaluate the If-Match / If-Unmodified-Since / If-None-Match /
 * If-Modified-Since preconditions for a GET against `state`, in the order
 * RFC 9110 §13.2.2 mandates:
 *
 *   1. If-Match (strong) fails → 412
 *   2. If-Unmodified-Since (only when If-Match absent) fails → 412
 *   3. If-None-Match (weak) matches → 304 for GET/HEAD
 *   4. If-Modified-Since (only when If-None-Match absent) not modified → 304
 *
 * Star values follow the spec: `If-Match: *` passes for any existing
 * resource, `If-None-Match: *` "matches" whenever the resource exists — and
 * this serve path only runs for resources that exist (missing objects 404
 * before evaluation).
 */
export function evaluatePreconditions(
  headers: HeaderLookup,
  state: ValidatorState,
): PreconditionOutcome {
  const ifMatch = headers.get('if-match')
  if (ifMatch !== null) {
    const matches =
      ifMatch.trim() === '*' ||
      parseEtagList(ifMatch).some((tag) => strongEtagCompare(tag, state.etag))
    if (!matches) return 'precondition_failed'
  } else {
    const ifUnmodifiedSince = headers.get('if-unmodified-since')
    if (ifUnmodifiedSince !== null) {
      const since = parseHttpDate(ifUnmodifiedSince)
      // Modified within or after the named second → precondition fails.
      if (since !== null && state.lastModifiedSeconds > since) return 'precondition_failed'
    }
  }

  const ifNoneMatch = headers.get('if-none-match')
  if (ifNoneMatch !== null) {
    const matches =
      ifNoneMatch.trim() === '*' ||
      parseEtagList(ifNoneMatch).some((tag) => weakEtagCompare(tag, state.etag))
    if (matches) return 'not_modified'
  } else {
    const ifModifiedSince = headers.get('if-modified-since')
    if (ifModifiedSince !== null) {
      const since = parseHttpDate(ifModifiedSince)
      // Not modified within the named second → 304.
      if (since !== null && state.lastModifiedSeconds <= since) return 'not_modified'
    }
  }

  return 'proceed'
}

/**
 * Evaluate If-Range (RFC 9110 §13.1.5) for a Range request: true means the
 * Range may be honored (condition passes or no If-Range was sent); false
 * means the Range must be ignored and the full representation sent instead.
 *
 * Entity-tag form uses the strong comparison; an HTTP-date form must match
 * the Last-Modified second exactly. Anything else (weak tags, malformed
 * values) fails the condition, exactly as the spec requires.
 */
export function ifRangeSatisfied(headers: HeaderLookup, state: ValidatorState): boolean {
  const ifRange = headers.get('if-range')
  if (ifRange === null) return true
  const value = ifRange.trim()
  // "A valid entity-tag can be distinguished from a valid HTTP-date by
  // examining the first three characters for a DQUOTE" — a weak tag (W/")
  // starts with 'W', fails the strong comparison below either way.
  if (value.startsWith('"') || value.startsWith('W/')) {
    return strongEtagCompare(value, state.etag)
  }
  const date = parseHttpDate(value)
  return date !== null && date === state.lastModifiedSeconds
}

/** True when the request carries any header that needs precondition evaluation. */
export function hasPreconditionHeaders(headers: HeaderLookup): boolean {
  return PRECONDITION_HEADERS.some((name) => headers.get(name) !== null)
}
