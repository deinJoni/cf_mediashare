/**
 * Loopback/private host classification for the dev-stub runtime guard.
 *
 * The auth stub (DEV_STUB_ACCESS) exists so `wrangler dev` can run without
 * Cloudflare Access configured. It must never authenticate internet-facing
 * traffic: a production deployment is always reached through a public
 * hostname (workers.dev or a custom domain), because Cloudflare's edge routes
 * requests to the worker by matching the request authority against the zone —
 * an attacker cannot make a forged loopback `Host` header reach the worker.
 * Dev servers, by contrast, are only ever reached on loopback or LAN hosts.
 *
 * The classifier is deliberately inclusive of unroutable address space
 * (RFC 1918, link-local, ULA) so a dev server bound to a LAN interface keeps
 * working for e.g. phone testing, while anything publicly routable fails
 * closed. Non-routable-by-definition hosts can never belong to a Cloudflare
 * zone, so including them cannot weaken the production posture.
 */

/** Parse dotted-quad IPv4 into a 32-bit number, or null when malformed. */
function parseIpv4(host: string): number | null {
  const parts = host.split('.')
  if (parts.length !== 4) return null
  let value = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const octet = Number(part)
    if (octet > 255) return null
    value = value * 256 + octet
  }
  return value >>> 0
}

/**
 * Expand an IPv6 host (brackets optional, `::` compression optional, dotted
 * IPv4 tail optional) into its eight 16-bit hextets, or null when malformed.
 * Zone ids (`fe80::1%eth0`) are not valid in URL hosts and rejected.
 */
export function parseIpv6Hextets(host: string): number[] | null {
  let bare = host.replace(/^\[/, '').replace(/\]$/, '')

  // IPv4-embedded tail (e.g. ::ffff:127.0.0.1): rewrite the dotted quad as
  // two hex hextets before expanding. (URL parsers normalize these to hex
  // form anyway; accepting both keeps the classifier total.)
  if (bare.includes('.') && bare.includes(':')) {
    const lastColon = bare.lastIndexOf(':')
    const ipv4 = parseIpv4(bare.slice(lastColon + 1))
    if (ipv4 === null) return null
    bare = `${bare.slice(0, lastColon + 1)}${(ipv4 >>> 16).toString(16)}:${(ipv4 & 0xffff).toString(16)}`
  }
  if (!/^[0-9a-fA-F:]+$/.test(bare)) return null

  const doubleColon = bare.indexOf('::')
  if (doubleColon !== bare.lastIndexOf('::')) return null // at most one "::"

  const expand = (side: string): number[] | null => {
    if (side === '') return []
    const groups = side.split(':')
    const hextets: number[] = []
    for (const group of groups) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return null
      hextets.push(parseInt(group, 16))
    }
    return hextets
  }

  if (doubleColon === -1) {
    const hextets = expand(bare)
    return hextets !== null && hextets.length === 8 ? hextets : null
  }

  const head = expand(bare.slice(0, doubleColon))
  const tail = expand(bare.slice(doubleColon + 2))
  if (head === null || tail === null) return null
  const missing = 8 - head.length - tail.length
  if (missing < 1) return null // "::" must compress at least one hextet
  return [...head, ...Array(missing).fill(0), ...tail]
}

/**
 * True when the host is loopback or publicly unroutable — the only places a
 * `wrangler dev` server can legitimately be reached. Anything else means the
 * deployment is internet-facing and the dev stub must fail closed.
 */
export function isLocalDevHost(hostname: string): boolean {
  const host = hostname.toLowerCase()
  if (host === 'localhost' || host.endsWith('.localhost')) return true

  const ipv4 = parseIpv4(host)
  if (ipv4 !== null) {
    const first = ipv4 >>> 24
    const second = (ipv4 >>> 16) & 0xff
    return (
      first === 127 || // loopback (127/8)
      first === 10 || // RFC 1918 (10/8)
      (first === 172 && second >= 16 && second <= 31) || // RFC 1918 (172.16/12)
      (first === 192 && second === 168) || // RFC 1918 (192.168/16)
      (first === 169 && second === 254) || // link-local (169.254/16)
      ipv4 === 0 // 0.0.0.0 — "this host" in a browser bar
    )
  }

  const hextets = parseIpv6Hextets(host)
  if (hextets !== null && hextets.length === 8) {
    const [h0, h1, h2, h3, h4, h5, h6, h7] = hextets as [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
    ]
    const isLoopback =
      h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0 && h6 === 0 && h7 === 1
    return (
      isLoopback || // ::1
      hextets.every((h) => h === 0) || // :: (unspecified)
      (h0 & 0xffc0) === 0xfe80 || // fe80::/10 link-local
      (h0 & 0xfe00) === 0xfc00 || // fc00::/7 unique-local
      // IPv4-mapped IPv6 (::ffff:a.b.c.d) — classify by the embedded address.
      (h0 === 0 &&
        h1 === 0 &&
        h2 === 0 &&
        h3 === 0 &&
        h4 === 0 &&
        h5 === 0xffff &&
        isLocalDevHost(`${h6 >>> 8}.${h6 & 0xff}.${h7 >>> 8}.${h7 & 0xff}`))
    )
  }

  return false
}
