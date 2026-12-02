import { describe, expect, it } from 'vitest'
import { resolveZipNames, sanitizeZipName } from './zip.js'

const enc = new TextEncoder()

describe('sanitizeZipName', () => {
  it('passes plain names through unchanged', () => {
    expect(sanitizeZipName('photo.jpg')).toBe('photo.jpg')
    expect(sanitizeZipName('dir/sub/photo-01 final.png')).toBe('dir/sub/photo-01 final.png')
  })

  it('normalizes backslash separators', () => {
    expect(sanitizeZipName('a\\b\\c.jpg')).toBe('a/b/c.jpg')
  })

  it('drops traversal segments but keeps the useful tail', () => {
    expect(sanitizeZipName('../../etc/passwd')).toBe('etc/passwd')
    expect(sanitizeZipName('../..')).toBe('file')
    expect(sanitizeZipName('..')).toBe('file')
  })

  it('replaces the Windows-reserved character set', () => {
    expect(sanitizeZipName('a<b>c:d"e|f?g*h.jpg')).toBe('a_b_c_d_e_f_g_h.jpg')
  })

  it('replaces control characters', () => {
    expect(sanitizeZipName('a\tb\nc.jpg')).toBe('a_b_c.jpg')
  })

  it('strips trailing dots and spaces from segments', () => {
    expect(sanitizeZipName('name...')).toBe('name')
    expect(sanitizeZipName('dir . /file .jpg')).toBe('dir/file .jpg')
  })

  it('drops empty and dot segments', () => {
    expect(sanitizeZipName('a//b')).toBe('a/b')
    expect(sanitizeZipName('a/./b')).toBe('a/b')
    expect(sanitizeZipName('/')).toBe('file')
    expect(sanitizeZipName('')).toBe('file')
  })

  it('trims outer whitespace but preserves unicode', () => {
    expect(sanitizeZipName(' 2024-05.jpg')).toBe('2024-05.jpg')
    expect(sanitizeZipName('münchen Überall.mp4')).toBe('münchen Überall.mp4')
  })

  it('caps at 400 bytes without splitting multibyte sequences', () => {
    // 399 ASCII bytes + a 2-byte char: byte 400 would split the ü in half.
    const name = 'a'.repeat(399) + 'ü' + 'z'.repeat(50) + '.jpg'
    const out = sanitizeZipName(name)
    const bytes = enc.encode(out)
    expect(bytes.length).toBeLessThanOrEqual(400)
    // ends at a complete character boundary — no replacement char
    expect(out).not.toContain('�')
    expect(out).toBe('a'.repeat(399))
  })

  it('never returns an empty string', () => {
    expect(sanitizeZipName('...')).toBe('file')
    expect(sanitizeZipName('   ')).toBe('file')
  })
})

describe('resolveZipNames dedupe', () => {
  it('passes unique names through in order', () => {
    expect(resolveZipNames(['a.jpg', 'b.jpg', 'c.jpg'])).toEqual(['a.jpg', 'b.jpg', 'c.jpg'])
  })

  it('dedupes duplicates with (n) suffixes', () => {
    expect(resolveZipNames(['a.jpg', 'a.jpg', 'a.jpg'])).toEqual([
      'a.jpg',
      'a (2).jpg',
      'a (3).jpg',
    ])
  })

  it('dedupes extensionless names', () => {
    expect(resolveZipNames(['file', 'file'])).toEqual(['file', 'file (2)'])
  })

  it('skips suffixes that are themselves taken', () => {
    expect(resolveZipNames(['a.jpg', 'a (2).jpg', 'a.jpg'])).toEqual([
      'a.jpg',
      'a (2).jpg',
      'a (3).jpg',
    ])
  })

  it('collides after sanitization, not before', () => {
    // distinct raw names that sanitize to the same entry name
    expect(resolveZipNames(['a<b.jpg', 'a>b.jpg'])).toEqual(['a_b.jpg', 'a_b (2).jpg'])
  })

  it('is deterministic for the same inputs', () => {
    const input = ['x/y.jpg', 'x\\y.jpg', 'z.jpg', 'z.jpg']
    expect(resolveZipNames(input)).toEqual(resolveZipNames(input))
  })

  it('terminates for duplicate names at the byte cap without an extension', () => {
    // Regression: capping the finished candidate could truncate the whole (n)
    // suffix, making every iteration identical — an infinite loop. The fix
    // caps the stem instead; this test would time out on the old code.
    const longName = 'a'.repeat(400) // no dot → no extension split
    const out = resolveZipNames([longName, longName, longName])
    expect(out).toHaveLength(3)
    expect(new Set(out).size).toBe(3)
    for (const name of out) expect(enc.encode(name).length).toBeLessThanOrEqual(400)
    expect(out[1]).toContain('(2)')
    expect(out[2]).toContain('(3)')
  })

  it('terminates for near-cap duplicate names with an extension', () => {
    const longName = 'b'.repeat(396) + '.jpg'
    const out = resolveZipNames([longName, longName])
    expect(new Set(out).size).toBe(2)
    for (const name of out) expect(enc.encode(name).length).toBeLessThanOrEqual(400)
    expect(out[1]).toMatch(/\(2\)\.jpg$/)
  })
})
