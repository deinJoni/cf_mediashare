import { describe, expect, it } from 'vitest'
import { isLocalDevHost, parseIpv6Hextets } from './local-host.js'

describe('isLocalDevHost', () => {
  it('accepts localhost names', () => {
    expect(isLocalDevHost('localhost')).toBe(true)
    expect(isLocalDevHost('foo.localhost')).toBe(true)
    expect(isLocalDevHost('LOCALHOST')).toBe(true)
  })

  it('accepts IPv4 loopback, RFC 1918, and link-local', () => {
    expect(isLocalDevHost('127.0.0.1')).toBe(true)
    expect(isLocalDevHost('127.0.0.53')).toBe(true)
    expect(isLocalDevHost('10.0.0.5')).toBe(true)
    expect(isLocalDevHost('10.255.255.255')).toBe(true)
    expect(isLocalDevHost('172.16.0.1')).toBe(true)
    expect(isLocalDevHost('172.31.255.254')).toBe(true)
    expect(isLocalDevHost('192.168.1.20')).toBe(true)
    expect(isLocalDevHost('169.254.0.1')).toBe(true)
    expect(isLocalDevHost('0.0.0.0')).toBe(true)
  })

  it('rejects publicly routable IPv4', () => {
    expect(isLocalDevHost('8.8.8.8')).toBe(false)
    expect(isLocalDevHost('172.15.0.1')).toBe(false) // just below 172.16/12
    expect(isLocalDevHost('172.32.0.1')).toBe(false) // just above 172.16/12
    expect(isLocalDevHost('192.167.0.1')).toBe(false)
    expect(isLocalDevHost('11.0.0.1')).toBe(false)
    expect(isLocalDevHost('126.255.255.255')).toBe(false)
    expect(isLocalDevHost('128.0.0.1')).toBe(false)
  })

  it('accepts IPv6 loopback, link-local, and ULA (bracketed as URL hostnames are)', () => {
    expect(isLocalDevHost('[::1]')).toBe(true)
    expect(isLocalDevHost('[0:0:0:0:0:0:0:1]')).toBe(true)
    expect(isLocalDevHost('[::]')).toBe(true)
    expect(isLocalDevHost('[fe80::1]')).toBe(true)
    expect(isLocalDevHost('[fe80::abcd:1234]')).toBe(true)
    expect(isLocalDevHost('[fc00::1]')).toBe(true)
    expect(isLocalDevHost('[fd12:3456::1]')).toBe(true)
  })

  it('classifies IPv4-mapped IPv6 by the embedded address', () => {
    expect(isLocalDevHost('[::ffff:127.0.0.1]')).toBe(true)
    expect(isLocalDevHost('[::ffff:192.168.0.1]')).toBe(true)
    expect(isLocalDevHost('[::ffff:8.8.8.8]')).toBe(false)
    // The hex-normalized form WHATWG URL parsers actually emit.
    expect(isLocalDevHost('[::ffff:7f00:1]')).toBe(true)
    expect(isLocalDevHost('[::ffff:c0a8:1]')).toBe(true)
    expect(isLocalDevHost('[::ffff:808:808]')).toBe(false)
  })

  it('rejects public IPv6 and malformed input', () => {
    expect(isLocalDevHost('[2606:4700::1111]')).toBe(false)
    expect(isLocalDevHost('[2001:db8::1]')).toBe(false)
    expect(isLocalDevHost('[::2]')).toBe(false)
    expect(isLocalDevHost('[ff02::1]')).toBe(false) // multicast is not dev-local
    expect(isLocalDevHost('[not-an-ip]')).toBe(false)
  })

  it('rejects public hostnames — the production case the guard exists for', () => {
    expect(isLocalDevHost('cf-mediashare.example.workers.dev')).toBe(false)
    expect(isLocalDevHost('photos.example.com')).toBe(false)
    expect(isLocalDevHost('localhost.evil.com')).toBe(false)
  })
})

describe('parseIpv6Hextets', () => {
  it('expands compressed and full forms', () => {
    expect(parseIpv6Hextets('[::1]')).toEqual([0, 0, 0, 0, 0, 0, 0, 1])
    expect(parseIpv6Hextets('fe80::abcd')).toEqual([0xfe80, 0, 0, 0, 0, 0, 0, 0xabcd])
    expect(parseIpv6Hextets('1:2:3:4:5:6:7:8')).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
  })

  it('rejects malformed input', () => {
    expect(parseIpv6Hextets('1:2:3:4:5:6:7')).toBeNull() // too few without ::
    expect(parseIpv6Hextets('1:2:3:4:5:6:7:8:9')).toBeNull() // too many
    expect(parseIpv6Hextets('1::2::3')).toBeNull() // two compressions
    expect(parseIpv6Hextets('gggg::')).toBeNull()
    expect(parseIpv6Hextets('12345::')).toBeNull() // hextet too wide
    expect(parseIpv6Hextets('example.com')).toBeNull()
  })
})
