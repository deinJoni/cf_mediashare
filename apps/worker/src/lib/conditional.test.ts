import { describe, expect, it } from 'vitest'
import { evaluatePreconditions, hasPreconditionHeaders, ifRangeSatisfied } from './conditional.js'
import type { ValidatorState } from './conditional.js'

const STATE: ValidatorState = {
  etag: '"abc123"',
  // 2024-06-01T12:00:00Z exactly, in HTTP-date whole seconds.
  lastModifiedSeconds: Math.floor(Date.parse('2024-06-01T12:00:00Z') / 1000),
}

function headersWith(entries: Record<string, string>): Headers {
  return new Headers(entries)
}

describe('evaluatePreconditions', () => {
  it('proceeds when no conditional headers are present', () => {
    expect(evaluatePreconditions(new Headers(), STATE)).toBe('proceed')
  })

  it('returns not_modified when If-None-Match matches exactly', () => {
    expect(evaluatePreconditions(headersWith({ 'if-none-match': '"abc123"' }), STATE)).toBe(
      'not_modified',
    )
  })

  it('returns not_modified for If-None-Match lists and star', () => {
    expect(
      evaluatePreconditions(headersWith({ 'if-none-match': '"other", "abc123"' }), STATE),
    ).toBe('not_modified')
    expect(evaluatePreconditions(headersWith({ 'if-none-match': '*' }), STATE)).toBe('not_modified')
  })

  it('compares If-None-Match weakly (W/ prefixes ignored on either side)', () => {
    expect(evaluatePreconditions(headersWith({ 'if-none-match': 'W/"abc123"' }), STATE)).toBe(
      'not_modified',
    )
  })

  it('proceeds when If-None-Match does not match', () => {
    expect(evaluatePreconditions(headersWith({ 'if-none-match': '"different"' }), STATE)).toBe(
      'proceed',
    )
  })

  it('returns precondition_failed when If-Match fails, never 304', () => {
    expect(evaluatePreconditions(headersWith({ 'if-match': '"different"' }), STATE)).toBe(
      'precondition_failed',
    )
    // Weak tags can never satisfy the strong comparison If-Match requires.
    expect(evaluatePreconditions(headersWith({ 'if-match': 'W/"abc123"' }), STATE)).toBe(
      'precondition_failed',
    )
  })

  it('proceeds when If-Match matches strongly or is a star', () => {
    expect(evaluatePreconditions(headersWith({ 'if-match': '"abc123"' }), STATE)).toBe('proceed')
    expect(evaluatePreconditions(headersWith({ 'if-match': '*' }), STATE)).toBe('proceed')
    expect(evaluatePreconditions(headersWith({ 'if-match': '"other", "abc123"' }), STATE)).toBe(
      'proceed',
    )
  })

  it('If-Match takes precedence over If-None-Match and If-Modified-Since', () => {
    // Failing If-Match → 412 even though If-None-Match would have matched.
    expect(
      evaluatePreconditions(
        headersWith({ 'if-match': '"different"', 'if-none-match': '"abc123"' }),
        STATE,
      ),
    ).toBe('precondition_failed')
    // Passing If-Match → evaluation continues to If-None-Match (step 3).
    expect(
      evaluatePreconditions(
        headersWith({ 'if-match': '"abc123"', 'if-none-match': '"abc123"' }),
        STATE,
      ),
    ).toBe('not_modified')
    // If-Unmodified-Since is ignored entirely when If-Match is present.
    expect(
      evaluatePreconditions(
        headersWith({
          'if-match': '"abc123"',
          'if-unmodified-since': 'Wed, 01 Jan 2020 00:00:00 GMT',
        }),
        STATE,
      ),
    ).toBe('proceed')
  })

  it('evaluates If-Unmodified-Since when If-Match is absent', () => {
    // Resource modified after the named second → 412.
    expect(
      evaluatePreconditions(
        headersWith({ 'if-unmodified-since': 'Sat, 01 Jun 2024 11:59:59 GMT' }),
        STATE,
      ),
    ).toBe('precondition_failed')
    // Modified exactly within the named second → passes.
    expect(
      evaluatePreconditions(
        headersWith({ 'if-unmodified-since': 'Sat, 01 Jun 2024 12:00:00 GMT' }),
        STATE,
      ),
    ).toBe('proceed')
    // Unparseable dates are ignored per RFC.
    expect(evaluatePreconditions(headersWith({ 'if-unmodified-since': 'not-a-date' }), STATE)).toBe(
      'proceed',
    )
  })

  it('evaluates If-Modified-Since only when If-None-Match is absent', () => {
    // Not modified within the named second → 304.
    expect(
      evaluatePreconditions(
        headersWith({ 'if-modified-since': 'Sat, 01 Jun 2024 12:00:00 GMT' }),
        STATE,
      ),
    ).toBe('not_modified')
    // Modified after the named second → proceed.
    expect(
      evaluatePreconditions(
        headersWith({ 'if-modified-since': 'Sat, 01 Jun 2024 11:59:59 GMT' }),
        STATE,
      ),
    ).toBe('proceed')
    // If-None-Match present (even non-matching) suppresses If-Modified-Since.
    expect(
      evaluatePreconditions(
        headersWith({
          'if-none-match': '"different"',
          'if-modified-since': 'Sat, 01 Jun 2024 12:00:00 GMT',
        }),
        STATE,
      ),
    ).toBe('proceed')
  })
})

describe('ifRangeSatisfied', () => {
  it('is satisfied when If-Range is absent', () => {
    expect(ifRangeSatisfied(new Headers(), STATE)).toBe(true)
  })

  it('matches entity tags with the strong comparison only', () => {
    expect(ifRangeSatisfied(headersWith({ 'if-range': '"abc123"' }), STATE)).toBe(true)
    expect(ifRangeSatisfied(headersWith({ 'if-range': '"different"' }), STATE)).toBe(false)
    // Weak tags always fail, even when the opaque tag matches.
    expect(ifRangeSatisfied(headersWith({ 'if-range': 'W/"abc123"' }), STATE)).toBe(false)
  })

  it('matches HTTP-dates only at exact second equality', () => {
    expect(
      ifRangeSatisfied(headersWith({ 'if-range': 'Sat, 01 Jun 2024 12:00:00 GMT' }), STATE),
    ).toBe(true)
    // One second of clock skew fails the condition → full representation.
    expect(
      ifRangeSatisfied(headersWith({ 'if-range': 'Sat, 01 Jun 2024 12:00:01 GMT' }), STATE),
    ).toBe(false)
    expect(ifRangeSatisfied(headersWith({ 'if-range': 'garbage' }), STATE)).toBe(false)
  })
})

describe('hasPreconditionHeaders', () => {
  it('detects any precondition header', () => {
    expect(hasPreconditionHeaders(new Headers())).toBe(false)
    expect(hasPreconditionHeaders(headersWith({ 'if-none-match': '"x"' }))).toBe(true)
    expect(hasPreconditionHeaders(headersWith({ 'if-match': '"x"' }))).toBe(true)
    expect(hasPreconditionHeaders(headersWith({ 'if-modified-since': 'x' }))).toBe(true)
    expect(hasPreconditionHeaders(headersWith({ 'if-unmodified-since': 'x' }))).toBe(true)
    expect(hasPreconditionHeaders(headersWith({ range: 'bytes=0-1' }))).toBe(false)
  })
})
