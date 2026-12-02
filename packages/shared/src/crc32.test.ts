import { describe, expect, it } from 'vitest'
import { Crc32 } from './zip.js'

const enc = new TextEncoder()

function crcOf(bytes: Uint8Array): number {
  const crc = new Crc32()
  crc.update(bytes)
  return crc.digest()
}

describe('Crc32', () => {
  it('matches the empty-input vector', () => {
    expect(crcOf(new Uint8Array(0))).toBe(0)
  })

  it('matches the classic "123456789" check value', () => {
    // ITU-T V.42 / PNG reference vector for CRC-32 (IEEE 802.3, reflected)
    expect(crcOf(enc.encode('123456789'))).toBe(0xcbf43926)
  })

  it('matches the pangram vector', () => {
    expect(crcOf(enc.encode('The quick brown fox jumps over the lazy dog'))).toBe(0x414fa339)
  })

  it('is incremental: chunked updates equal one-shot', () => {
    const data = enc.encode('123456789')
    const crc = new Crc32()
    for (const byte of data) crc.update(new Uint8Array([byte]))
    expect(crc.digest()).toBe(crcOf(data))
  })

  it('is incremental across uneven chunk boundaries', () => {
    const data = enc.encode('The quick brown fox jumps over the lazy dog')
    const crc = new Crc32()
    crc.update(data.subarray(0, 7))
    crc.update(data.subarray(7, 7)) // empty chunk
    crc.update(data.subarray(7))
    expect(crc.digest()).toBe(0x414fa339)
  })

  it('digest() does not mutate state for a subsequent update', () => {
    const crc = new Crc32()
    crc.update(enc.encode('12345678'))
    const partial = crc.digest()
    crc.update(enc.encode('9'))
    expect(crc.digest()).toBe(0xcbf43926)
    expect(partial).not.toBe(0xcbf43926)
  })
})
