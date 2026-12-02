import { describe, expect, it } from 'vitest'
import { partitionArchive, zipPlannedSize, zipStore, type ZipEntryInput } from './zip.js'

const enc = new TextEncoder()

// --- helpers -----------------------------------------------------------------

function streamOf(...chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(c)
      controller.close()
    },
  })
}

async function collect(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader()
  const parts: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
    total += value.byteLength
  }
  const out = new Uint8Array(total)
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.byteLength
  }
  return out
}

function entry(name: string, content: string | Uint8Array, sizeBytes?: number): ZipEntryInput {
  const bytes = typeof content === 'string' ? enc.encode(content) : content
  return {
    name,
    sizeBytes: sizeBytes ?? bytes.byteLength,
    modifiedAt: new Date('2024-03-15T10:30:00Z'),
    body: streamOf(bytes),
  }
}

async function zipBytes(entries: ZipEntryInput[]): Promise<Uint8Array> {
  return collect(zipStore(entries))
}

function u16le(b: Uint8Array, at: number): number {
  return b[at]! | (b[at + 1]! << 8)
}
function u32le(b: Uint8Array, at: number): number {
  return (b[at]! | (b[at + 1]! << 8) | (b[at + 2]! << 16) | (b[at + 3]! << 24)) >>> 0
}

interface CdRecord {
  crc: number
  csize: number
  usize: number
  lfhOffset: number
  name: string
  extraLen: number
  recordStart: number
  versionNeeded: number
}

/** Walk the central directory by scanning for CD signatures. */
function parseCentralDirectory(bytes: Uint8Array): CdRecord[] {
  const records: CdRecord[] = []
  for (let at = 0; at + 46 <= bytes.length; at++) {
    if (u32le(bytes, at) !== 0x02014b50) continue
    const nameLen = u16le(bytes, at + 28)
    const extraLen = u16le(bytes, at + 30)
    records.push({
      versionNeeded: u16le(bytes, at + 6),
      crc: u32le(bytes, at + 16),
      csize: u32le(bytes, at + 20),
      usize: u32le(bytes, at + 24),
      extraLen,
      lfhOffset: u32le(bytes, at + 42),
      name: new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLen)),
      recordStart: at,
    })
    at += 46 + nameLen + extraLen - 1 // loop increments past the record
  }
  return records
}

// --- binary layout ------------------------------------------------------------

describe('zipStore binary layout', () => {
  it('empty archive is exactly a bare EOCD', async () => {
    const bytes = await zipBytes([])
    expect(bytes.byteLength).toBe(22)
    expect(u32le(bytes, 0)).toBe(0x06054b50)
    expect(u16le(bytes, 8)).toBe(0) // entry count
    expect(u16le(bytes, 10)).toBe(0)
  })

  it('single small file: LFH, data, descriptor, central directory, EOCD', async () => {
    const content = 'hello zip world'
    const bytes = await zipBytes([entry('hello.txt', content)])

    // LFH at 0
    expect(u32le(bytes, 0)).toBe(0x04034b50)
    expect(u16le(bytes, 4)).toBe(20) // version needed (non-zip64)
    expect(u16le(bytes, 6)).toBe((1 << 11) | (1 << 3)) // UTF-8 + data-descriptor flags
    expect(u16le(bytes, 8)).toBe(0) // store method
    expect(u32le(bytes, 14)).toBe(0) // crc zeroed in LFH (rides in descriptor)
    expect(u32le(bytes, 18)).toBe(0) // csize zeroed
    expect(u32le(bytes, 22)).toBe(0) // usize zeroed
    const nameLen = u16le(bytes, 26)
    expect(u16le(bytes, 28)).toBe(0) // no LFH extra
    expect(new TextDecoder().decode(bytes.subarray(30, 30 + nameLen))).toBe('hello.txt')

    // body right after the LFH
    const bodyStart = 30 + nameLen
    expect(new TextDecoder().decode(bytes.subarray(bodyStart, bodyStart + content.length))).toBe(
      content,
    )

    // data descriptor: sig + crc + csize + usize (u32 each for non-zip64)
    const ddAt = bodyStart + content.length
    expect(u32le(bytes, ddAt)).toBe(0x08074b50)
    const crcInDd = u32le(bytes, ddAt + 4)
    expect(u32le(bytes, ddAt + 8)).toBe(content.length) // csize
    expect(u32le(bytes, ddAt + 12)).toBe(content.length) // usize
    expect(crcInDd).toBe(0xdac2895d) // CRC32 of 'hello zip world' per zlib

    // central directory follows
    const cdAt = ddAt + 16
    expect(u32le(bytes, cdAt)).toBe(0x02014b50)
    expect(u32le(bytes, cdAt + 16)).toBe(crcInDd) // CD crc matches descriptor crc

    // EOCD terminates
    expect(u32le(bytes, bytes.length - 22)).toBe(0x06054b50)
  })

  it('writes the correct MS-DOS datetime from modifiedAt', async () => {
    const bytes = await zipBytes([entry('a.txt', 'x')])
    // 2024-03-15 10:30:00 UTC → time = (10<<11)|(30<<5)|(0>>1), date = ((2024-1980)<<9)|(3<<5)|15
    expect(u16le(bytes, 10)).toBe((10 << 11) | (30 << 5))
    expect(u16le(bytes, 12)).toBe(((2024 - 1980) << 9) | (3 << 5) | 15)
  })

  it('local header offsets in the CD point at real LFH signatures', async () => {
    const bytes = await zipBytes([
      entry('one.txt', 'first'),
      entry('two.txt', 'second!!'),
      entry('three.txt', '333'),
    ])
    const cd = parseCentralDirectory(bytes)
    expect(cd.map((r) => r.name)).toEqual(['one.txt', 'two.txt', 'three.txt'])
    for (const rec of cd) {
      expect(u32le(bytes, rec.lfhOffset)).toBe(0x04034b50)
    }
    // store mode: csize == usize == real content length, offsets strictly increasing
    expect(cd[0]!.csize).toBe(5)
    expect(cd[1]!.csize).toBe(8)
    expect(cd[2]!.csize).toBe(3)
    expect(cd[1]!.lfhOffset).toBeGreaterThan(cd[0]!.lfhOffset)
    expect(cd[2]!.lfhOffset).toBeGreaterThan(cd[1]!.lfhOffset)
  })

  it('CRC in the descriptor matches the CRC in the central directory', async () => {
    const content = enc.encode('crc check content with some length to it')
    const bytes = await zipBytes([entry('crc.bin', content)])
    const cd = parseCentralDirectory(bytes)
    expect(cd).toHaveLength(1)
    // scan for the data descriptor signature after the body
    const ddAt = 30 + 'crc.bin'.length + content.byteLength
    expect(u32le(bytes, ddAt)).toBe(0x08074b50)
    expect(u32le(bytes, ddAt + 4)).toBe(cd[0]!.crc)
  })

  it('streams entries lazily in order', async () => {
    const order: string[] = []
    async function* lazy(): AsyncIterable<ZipEntryInput> {
      order.push('a-start')
      yield entry('a.txt', 'aaa')
      order.push('b-start')
      yield entry('b.txt', 'bbb')
    }
    await collect(zipStore(lazy()))
    expect(order).toEqual(['a-start', 'b-start'])
  })

  it('is byte-identical for identical inputs', async () => {
    const make = () => [entry('x.txt', 'same content'), entry('y.txt', 'more')]
    expect(await zipBytes(make())).toEqual(await zipBytes(make()))
  })
})

// --- planned size -------------------------------------------------------------

describe('zipPlannedSize', () => {
  async function expectExact(entries: { name: string; content: string }[]): Promise<void> {
    const planned = zipPlannedSize(
      entries.map((e) => ({ name: e.name, sizeBytes: enc.encode(e.content).byteLength })),
    )
    const emitted = await zipBytes(entries.map((e) => entry(e.name, e.content)))
    expect(emitted.byteLength).toBe(planned)
  }

  it('empty archive: 22 bytes', () => {
    expect(zipPlannedSize([])).toBe(22)
  })

  it('exact for a single file', async () => {
    await expectExact([{ name: 'a.txt', content: 'abc' }])
  })

  it('exact for multiple files incl. zero-byte content', async () => {
    await expectExact([
      { name: 'a.txt', content: 'abc' },
      { name: 'empty.bin', content: '' },
      { name: 'deep/nested/c.mp4', content: 'x'.repeat(5000) },
    ])
  })

  it('exact when names are sanitized and deduplicated', async () => {
    // sanitize/dedupe change the emitted name bytes; the planner must run the
    // same resolution or Content-Length would drift.
    await expectExact([
      { name: 'a<b.jpg', content: '1' },
      { name: 'a>b.jpg', content: '22' },
      { name: 'a>b.jpg', content: '333' },
    ])
  })

  it('exact for unicode names', async () => {
    await expectExact([
      { name: 'münchen.jpg', content: 'bytes' },
      { name: ' .mp4', content: 'more bytes' },
    ])
  })

  it('exact for near-cap-length names', async () => {
    const longName = 'n'.repeat(390) + '.bin'
    await expectExact([
      { name: longName, content: 'x' },
      { name: longName, content: 'yy' }, // forces the (2) dedupe path
    ])
  })

  it('zip64 arithmetic: accounts for wider descriptors, extras, and EOCD64', () => {
    const GIB4 = 0xffffffff
    const small = zipPlannedSize([{ name: 'a.bin', sizeBytes: 100 }])
    const large = zipPlannedSize([{ name: 'a.bin', sizeBytes: GIB4 }])
    // delta = body size delta + DD width delta (16→24) + CD extra (0→20) + EOCD64+locator (76)
    expect(large - small).toBe(GIB4 - 100 + 8 + 20 + 76)
  })

  it('zip64 arithmetic with mixed small and large entries', () => {
    const GIB4 = 0xffffffff
    const entries = [
      { name: 'small.bin', sizeBytes: 10 },
      { name: 'large.bin', sizeBytes: GIB4 + 5 },
      { name: 'small2.bin', sizeBytes: 20 },
    ]
    // hand-computed expectation:
    // per small entry: 30+name+size+16 dd; large: 30+name+size+24 dd
    // cd: small 46+name, large 46+name+20 (zip64 usize+csize extra).
    // small2 sits *behind* the large entry, so its local header offset overflows
    // u32 too — it carries a 12-byte offset-only zip64 extra even though the
    // entry itself is small.
    // end: zip64 eocd 56 + locator 20 + eocd 22
    const names = entries.map((e) => e.name)
    const perEntryData =
      30 +
      names[0]!.length +
      10 +
      16 +
      (30 + names[1]!.length + GIB4 + 5 + 24) +
      (30 + names[2]!.length + 20 + 16)
    const cd = 46 + names[0]!.length + (46 + names[1]!.length + 20) + (46 + names[2]!.length + 12)
    expect(zipPlannedSize(entries)).toBe(perEntryData + cd + 56 + 20 + 22)
  })
})

// --- backpressure ---------------------------------------------------------------

describe('zipStore backpressure', () => {
  const CHUNK = 64 * 1024

  /**
   * A body that produces `total` bytes in CHUNK-sized pieces and counts how
   * many bytes it was asked for. Being pull-driven, it only produces when the
   * zip writer actually reads — so `produced` tracks upstream consumption.
   */
  function countedBody(total: number): {
    body: ReadableStream<Uint8Array>
    stats: { produced: number }
  } {
    const stats = { produced: 0 }
    let remaining = total
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        if (remaining <= 0) {
          c.close()
          return
        }
        const n = Math.min(CHUNK, remaining)
        remaining -= n
        stats.produced += n
        c.enqueue(new Uint8Array(n))
      },
    })
    return { body, stats }
  }

  it('does not outrun a stalled consumer: production stays bounded and stops', async () => {
    // 100 MiB of supply; the consumer reads two chunks and then never again.
    const { body, stats } = countedBody(100 * 1024 * 1024)
    const zip = zipStore([{ name: 'big.bin', sizeBytes: 100 * 1024 * 1024, body }])
    const reader = zip.getReader()
    await reader.read()
    await reader.read()

    // Let production run as far as it can. With real backpressure it
    // quiesces within a few microtasks; a broken writer draining the body
    // would never quiesce, which both the stability loop and the bound catch.
    let prev = -1
    for (let i = 0; i < 30 && stats.produced !== prev; i++) {
      prev = stats.produced
      await new Promise((r) => setTimeout(r, 10))
    }
    // The output queue (512 KiB) plus at most a couple of in-flight/body-
    // queue chunks is the ceiling — far below the 100 MiB supply.
    expect(stats.produced).toBeLessThan(2 * 1024 * 1024)
    // Production fully stopped rather than merely slowing down.
    expect(stats.produced).toBe(prev)
    await reader.cancel()
  })

  it('throttles a fast producer to the pace of a slow consumer', async () => {
    const { body, stats } = countedBody(8 * 1024 * 1024)
    const zip = zipStore([{ name: 'big.bin', sizeBytes: 8 * 1024 * 1024, body }])
    const reader = zip.getReader()
    // Read a few chunks slowly, watching the gap between what the producer
    // was asked for and what the consumer actually received.
    let consumed = 0
    for (let i = 0; i < 3; i++) {
      const { done, value } = await reader.read()
      if (done) break
      consumed += value.byteLength
      await new Promise((r) => setTimeout(r, 5))
    }
    // Producer runs ahead only by the bounded queue depth, not by design.
    expect(stats.produced - consumed).toBeLessThan(2 * 1024 * 1024)
    await reader.cancel()
  })

  it('cancel propagates to the in-flight entry body and the entries iterator', async () => {
    let bodyCancelled = false
    let iteratorReturned = false
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        c.enqueue(new Uint8Array(CHUNK))
      },
      cancel() {
        bodyCancelled = true
      },
    })
    async function* entries(): AsyncIterable<ZipEntryInput> {
      try {
        yield { name: 'x.bin', sizeBytes: 10 * 1024 * 1024, body }
      } finally {
        iteratorReturned = true
      }
    }
    const reader = zipStore(entries()).getReader()
    await reader.read()
    await reader.cancel()
    await new Promise((r) => setTimeout(r, 20))
    expect(bodyCancelled).toBe(true)
    expect(iteratorReturned).toBe(true)
  })

  it('streams multi-entry archives to a slow consumer without stalling', async () => {
    // Exercises the drain/refill machinery: every consumer read must retrigger
    // production or this deadlocks and times out. Many small chunks force many
    // refill cycles; comparing against the fast-collected reference proves the
    // pacing never distorts the byte stream.
    const makeEntries = () =>
      [0, 1, 2].map((n) => {
        let remaining = 300 * 1024
        return {
          name: `f${n}.bin`,
          sizeBytes: 300 * 1024,
          modifiedAt: new Date('2024-03-15T10:30:00Z'),
          body: new ReadableStream<Uint8Array>({
            pull(c) {
              if (remaining <= 0) {
                c.close()
                return
              }
              const len = Math.min(8192, remaining)
              remaining -= len
              c.enqueue(new Uint8Array(len).fill(n + 1))
            },
          }),
        }
      })

    const reference = await collect(zipStore(makeEntries()))

    const reader = zipStore(makeEntries()).getReader()
    const parts: Uint8Array[] = []
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      parts.push(value)
      await new Promise((r) => setTimeout(r, 0)) // pace the consumer
    }
    const total = parts.reduce((sum, p) => sum + p.byteLength, 0)
    const slow = new Uint8Array(total)
    let at = 0
    for (const p of parts) {
      slow.set(p, at)
      at += p.byteLength
    }
    expect(slow).toEqual(reference)
    expect(slow.byteLength).toBe(
      zipPlannedSize([0, 1, 2].map((n) => ({ name: `f${n}.bin`, sizeBytes: 300 * 1024 }))),
    )
  })

  it('skips zero-length body chunks without corrupting the stream', async () => {
    const content = enc.encode('content around empty chunks')
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(content.subarray(0, 7))
        c.enqueue(new Uint8Array(0)) // empty chunks must not appear in the output
        c.enqueue(new Uint8Array(0))
        c.enqueue(content.subarray(7))
        c.close()
      },
    })
    const bytes = await collect(zipStore([{ name: 'a.txt', sizeBytes: content.length, body }]))
    // Planned size accounts for the real content only; exactness would break
    // if zero-length chunks shifted the layout.
    expect(bytes.byteLength).toBe(zipPlannedSize([{ name: 'a.txt', sizeBytes: content.length }]))
    const cd = parseCentralDirectory(bytes)
    expect(cd).toHaveLength(1)
  })
})

describe('zipStore zip64 structure', () => {
  // A real 4 GiB body is impractical in a unit test, but the zip64 decision is
  // driven by the declared sizeBytes, so the structural layout is exercisable
  // with a small body. (The resulting file is intentionally not extractable —
  // this validates structure, not content.)
  const GIB4 = 0xffffffff

  async function zip64Bytes(): Promise<Uint8Array> {
    return zipBytes([entry('big.bin', new Uint8Array(4), GIB4)])
  }

  it('LFH uses version 45 for zip64 entries', async () => {
    const bytes = await zip64Bytes()
    expect(u16le(bytes, 4)).toBe(45)
  })

  it('data descriptor carries u64 sizes (24 bytes total)', async () => {
    const bytes = await zip64Bytes()
    const ddAt = 30 + 'big.bin'.length + 4 // name + 4 body bytes
    expect(u32le(bytes, ddAt)).toBe(0x08074b50)
    // u64 csize at ddAt+8: low word = GIB4, high word = 0
    expect(u32le(bytes, ddAt + 8)).toBe(GIB4)
    expect(u32le(bytes, ddAt + 12)).toBe(0)
    expect(u32le(bytes, ddAt + 16)).toBe(GIB4) // usize low
    expect(u32le(bytes, ddAt + 20)).toBe(0) // usize high
  })

  it('central directory uses sentinels plus a 0x0001 zip64 extra', async () => {
    const bytes = await zip64Bytes()
    const cd = parseCentralDirectory(bytes)
    expect(cd).toHaveLength(1)
    const rec = cd[0]!
    expect(rec.csize).toBe(0xffffffff)
    expect(rec.usize).toBe(0xffffffff)
    expect(rec.versionNeeded).toBe(45)
    expect(rec.extraLen).toBe(20) // 4 header + 8+8 for usize+csize
    // zip64 extra tag
    expect(u16le(bytes, rec.recordStart + 46 + 'big.bin'.length)).toBe(0x0001)
  })

  it('emits the zip64 EOCD and locator before the classic EOCD', async () => {
    const bytes = await zip64Bytes()
    const eocdAt = bytes.length - 22
    const locatorAt = eocdAt - 20
    const zip64EocdAt = locatorAt - 56
    expect(u32le(bytes, zip64EocdAt)).toBe(0x06064b50)
    expect(u32le(bytes, locatorAt)).toBe(0x07064b50)
    expect(u32le(bytes, eocdAt)).toBe(0x06054b50)
    // classic EOCD carries sentinel values
    expect(u16le(bytes, eocdAt + 8)).toBe(0xffff)
    expect(u32le(bytes, eocdAt + 12)).toBe(0xffffffff)
  })
})

// --- partitionArchive -------------------------------------------------------------

describe('partitionArchive', () => {
  const sized = (size: number) => ({ size })

  it('empty input produces no parts', () => {
    expect(partitionArchive([], (x: { size: number }) => x.size)).toEqual([])
  })

  it('single item, single part', () => {
    expect(partitionArchive([sized(10)], (x) => x.size, 100, 5)).toEqual([[sized(10)]])
  })

  it('closes a part when the next item would exceed the byte bound', () => {
    // 60 fits; 60+50=110 exceeds 100 → close [60]; 50+10 fit together.
    const items = [sized(60), sized(50), sized(10)]
    const parts = partitionArchive(items, (x) => x.size, 100, 10)
    expect(parts).toEqual([[sized(60)], [sized(50), sized(10)]])
  })

  it('an exactly-full part closes before the next item', () => {
    const items = [sized(60), sized(40), sized(1)]
    const parts = partitionArchive(items, (x) => x.size, 100, 10)
    expect(parts).toEqual([[sized(60), sized(40)], [sized(1)]])
  })

  it('an item larger than the bound gets a part to itself', () => {
    const items = [sized(10), sized(500), sized(10)]
    const parts = partitionArchive(items, (x) => x.size, 100, 10)
    expect(parts.map((p) => p.length)).toEqual([1, 1, 1])
    expect(parts[1]![0]!.size).toBe(500)
  })

  it('closes a part at the item-count bound', () => {
    const items = [sized(1), sized(1), sized(1), sized(1)]
    const parts = partitionArchive(items, (x) => x.size, 1000, 3)
    expect(parts.map((p) => p.length)).toEqual([3, 1])
  })

  it('preserves input order across parts', () => {
    const items = [1, 2, 3, 4, 5].map((n) => ({ n, size: 60 }))
    const parts = partitionArchive(items, (x) => x.size, 100, 10)
    expect(parts.flat().map((x) => x.n)).toEqual([1, 2, 3, 4, 5])
  })
})
