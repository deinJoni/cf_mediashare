import { describe, expect, it } from 'vitest'
import { parsePositiveInteger } from './config.js'

describe('parsePositiveInteger', () => {
  it('parses positive decimal integer strings', () => {
    expect(parsePositiveInteger('1')).toBe(1)
    expect(parsePositiveInteger('5368709120')).toBe(5_368_709_120)
    expect(parsePositiveInteger(' 42 ')).toBe(42)
    expect(parsePositiveInteger('00042')).toBe(42)
  })

  it('rejects missing, empty, and non-decimal values', () => {
    for (const value of [undefined, null, '', '   ', 'abc', '1.5', '-1', '+1', '1e3', 'Infinity']) {
      expect(parsePositiveInteger(value)).toBeNull()
    }
  })

  it('rejects zero and unsafe integers instead of allowing lossy comparisons', () => {
    expect(parsePositiveInteger('0')).toBeNull()
    expect(parsePositiveInteger('000')).toBeNull()
    expect(parsePositiveInteger(String(Number.MAX_SAFE_INTEGER))).toBe(Number.MAX_SAFE_INTEGER)
    expect(parsePositiveInteger(String(Number.MAX_SAFE_INTEGER + 1))).toBeNull()
    expect(parsePositiveInteger('9'.repeat(100))).toBeNull()
  })
})
