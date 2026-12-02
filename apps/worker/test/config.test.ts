import { describe, expect, it } from 'vitest'
import { maxUploadBytes } from '../src/lib/config.js'

function envWithMaxUploadBytes(value: string | undefined): { MAX_UPLOAD_BYTES: string } {
  // The cast intentionally models an operator-edited/missing binding: the
  // runtime guard exists precisely because TypeScript cannot prove wrangler vars.
  return { MAX_UPLOAD_BYTES: value as string }
}

describe('maxUploadBytes', () => {
  it('parses a positive decimal byte count', () => {
    expect(maxUploadBytes(envWithMaxUploadBytes('1024'))).toBe(1024)
    expect(maxUploadBytes(envWithMaxUploadBytes(' 5368709120 '))).toBe(5_368_709_120)
  })

  it.each([
    undefined,
    '',
    'abc',
    '0',
    '-1',
    '1.5',
    '1e3',
    'Infinity',
    String(Number.MAX_SAFE_INTEGER + 1),
  ])('fails fast instead of disabling comparisons for %s', (value) => {
    expect(() => maxUploadBytes(envWithMaxUploadBytes(value))).toThrow(/Invalid MAX_UPLOAD_BYTES/)
  })
})
