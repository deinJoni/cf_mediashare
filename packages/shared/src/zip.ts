/**
 * Streaming store-mode ZIP writer (F6) — one implementation shared by the
 * Worker archive route and the browser's client-side download path.
 *
 * Design notes:
 * - Store mode only (method 0): photos/videos are already compressed; the zip
 *   is a pure container, so nothing burns CPU re-encoding bytes.
 * - Data descriptors (bit 3): entry sizes are known upfront (D1/R2 metadata)
 *   but CRC32 is only known after streaming, so crc/sizes ride in a trailer
 *   after each file's data. Legal per APPNOTE and read by every mainstream
 *   unzipper (macOS/iOS/Windows included).
 * - ZIP64: engaged per-entry when a size or offset overflows u32, plus the
 *   EOCD records when the archive itself does — required once a single
 *   original can exceed 4 GiB.
 * - O(1) memory: entries stream through; the only state kept is the central
 *   directory (metadata, not bytes) and a small CRC32 table.
 * - Pure TS + Web Streams: runs identically in workerd and the browser.
 */
import { ARCHIVE_PART_MAX_BYTES, ARCHIVE_PART_MAX_ITEMS } from './constants.js'

/**
 * Split an ordered item list into bounded archive parts (F6): a part closes
 * when the next item would push it past the byte or item bound. An item larger
 * than the byte bound gets a part to itself — boundedness is about resumable
 * downloads, not a hard ceiling. `sizeOf` lets callers partition whatever row
 * shape they hold (D1 `size_bytes` rows, wire `sizeBytes` media). Items go in
 * archive order (newest first, matching the gallery).
 */
export function partitionArchive<T>(
  items: T[],
  sizeOf: (item: T) => number,
  maxBytes = ARCHIVE_PART_MAX_BYTES,
  maxItems = ARCHIVE_PART_MAX_ITEMS,
): T[][] {
  const parts: T[][] = []
  let current: T[] = []
  let bytes = 0
  for (const item of items) {
    const size = sizeOf(item)
    if (current.length > 0 && (bytes + size > maxBytes || current.length >= maxItems)) {
      parts.push(current)
      current = []
      bytes = 0
    }
    current.push(item)
    bytes += size
  }
  if (current.length > 0) parts.push(current)
  return parts
}

// --- CRC32 (IEEE 802.3, reflected) -------------------------------------------
// Slice-by-8 table-driven CRC: every streamed archive byte passes through this
// (store mode compresses nothing, so the CRC is the archive's dominant CPU
// cost), and a max-size part is several GiB. Measured in node/V8 — the same
// JIT family workerd runs — slice-by-8 with manual little-endian assembly
// processes ~1.2 GiB/s vs ~0.18 GiB/s byte-by-byte (~7×), beating slice-by-16
// (table cache pressure) and DataView reads. Pure TS: a WASM module can't be
// instantiated synchronously inside an isomorphic package whose consumers
// import it as source, so it would force async initialization onto every
// caller for marginal gain over what the JIT already achieves here.
//
// Table recurrence: T[k][n] = (T[k-1][n] >>> 8) ^ T[0][T[k-1][n] & 0xff].
// In the block loop the first stream byte is the low byte of `one` — matching
// the byte-by-byte recurrence, where the first byte is XORed into the low
// byte of the state — so block and tail paths compose freely across chunk
// boundaries. Verified against the classic check vectors in crc32.test.ts.

let crcTables: Uint32Array[] | null = null

function getCrcTables(): Uint32Array[] {
  if (crcTables === null) {
    const t0 = new Uint32Array(256)
    for (let n = 0; n < 256; n++) {
      let c = n
      for (let k = 0; k < 8; k++) {
        c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      }
      t0[n] = c >>> 0
    }
    const tables: Uint32Array[] = [t0]
    for (let t = 1; t < 8; t++) {
      const prev = tables[t - 1] as Uint32Array
      const cur = new Uint32Array(256)
      for (let n = 0; n < 256; n++) {
        const p = prev[n] as number
        cur[n] = ((p >>> 8) ^ (t0[p & 0xff] as number)) >>> 0
      }
      tables.push(cur)
    }
    crcTables = tables
  }
  return crcTables
}

/** Running CRC32 state — update() per chunk, digest() once at the end. */
export class Crc32 {
  private state = 0xffffffff

  update(chunk: Uint8Array): void {
    const tables = getCrcTables()
    const t0 = tables[0] as Uint32Array
    const t1 = tables[1] as Uint32Array
    const t2 = tables[2] as Uint32Array
    const t3 = tables[3] as Uint32Array
    const t4 = tables[4] as Uint32Array
    const t5 = tables[5] as Uint32Array
    const t6 = tables[6] as Uint32Array
    const t7 = tables[7] as Uint32Array
    let c = this.state
    const len = chunk.length
    let at = 0
    for (; at + 8 <= len; at += 8) {
      const one =
        c ^
        ((chunk[at] as number) |
          ((chunk[at + 1] as number) << 8) |
          ((chunk[at + 2] as number) << 16) |
          ((chunk[at + 3] as number) << 24))
      const two =
        (chunk[at + 4] as number) |
        ((chunk[at + 5] as number) << 8) |
        ((chunk[at + 6] as number) << 16) |
        ((chunk[at + 7] as number) << 24)
      c =
        (t7[one & 0xff] as number) ^
        (t6[(one >>> 8) & 0xff] as number) ^
        (t5[(one >>> 16) & 0xff] as number) ^
        (t4[(one >>> 24) & 0xff] as number) ^
        (t3[two & 0xff] as number) ^
        (t2[(two >>> 8) & 0xff] as number) ^
        (t1[(two >>> 16) & 0xff] as number) ^
        (t0[(two >>> 24) & 0xff] as number)
    }
    for (; at < len; at++) {
      c = (t0[(c ^ (chunk[at] as number)) & 0xff] as number) ^ (c >>> 8)
    }
    this.state = c
  }

  digest(): number {
    return (this.state ^ 0xffffffff) >>> 0
  }
}

// --- Entry names --------------------------------------------------------------

// eslint-disable-next-line no-control-regex -- stripping control chars is the point
const BAD_CHARS_RE = /[\x00-\x1f<>:"|?*]/g
const encoder = new TextEncoder()
const MAX_NAME_BYTES = 400

/**
 * Make one path segment safe for a zip entry: strip control chars and the
 * Windows-reserved set, drop empties/dots segments entirely. Returns null when
 * nothing usable remains.
 */
function sanitizeSegment(segment: string): string | null {
  const cleaned = segment
    .replace(BAD_CHARS_RE, '_')
    .replace(/[. ]+$/, '')
    .trim()
  if (cleaned === '' || cleaned === '.' || cleaned === '..') return null
  return cleaned
}

/** Cap a UTF-8 string at `maxBytes` without splitting a multibyte sequence. */
function capUtf8(value: string, maxBytes: number): string {
  const bytes = encoder.encode(value)
  if (bytes.length <= maxBytes) return value
  // Walk code points and keep whole ones that fit: byte-truncating and
  // decoding back would turn a half-cut sequence into U+FFFD, which is 3
  // bytes itself and can push the result *over* the cap.
  let out = ''
  let used = 0
  for (const ch of value) {
    const cp = ch.codePointAt(0) as number
    const len = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4
    if (used + len > maxBytes) break
    out += ch
    used += len
  }
  return out
}

/**
 * Sanitize a user-supplied file name into a safe zip entry path: normalize
 * separators, drop traversal segments, cap length. Never returns ''.
 */
export function sanitizeZipName(name: string): string {
  const segments = name
    .replaceAll('\\', '/')
    .split('/')
    .map(sanitizeSegment)
    .filter((s): s is string => s !== null)
  const joined = segments.join('/') || 'file'
  return capUtf8(joined, MAX_NAME_BYTES)
}

/** `name (2).ext`-style dedupe against an already-used set. Mutates `used`. */
function dedupeName(base: string, used: Set<string>): string {
  if (!used.has(base)) {
    used.add(base)
    return base
  }
  const dot = base.lastIndexOf('.')
  const stem = dot > 0 ? base.slice(0, dot) : base
  const ext = dot > 0 ? base.slice(dot) : ''
  for (let n = 2; ; n++) {
    const suffix = ` (${n})${ext}`
    // Cap the stem, not the candidate: truncating the finished candidate can
    // eat the entire suffix for near-cap names, making every iteration produce
    // the same string — an infinite loop. Reserving the suffix bytes keeps
    // candidates distinct, so the loop always terminates.
    const stemCap = Math.max(1, MAX_NAME_BYTES - encoder.encode(suffix).length)
    const candidate = capUtf8(stem, stemCap) + suffix
    if (!used.has(candidate)) {
      used.add(candidate)
      return candidate
    }
  }
}

/**
 * Resolve the final entry names for an archive — sanitized and deduplicated.
 * Deterministic: same inputs, same output. {@link zipPlannedSize} runs the same
 * resolution so a Content-Length computed from it can't drift from what the
 * writer actually emits (the writer applies this logic lazily, per entry).
 */
export function resolveZipNames(names: string[]): string[] {
  const used = new Set<string>()
  return names.map((raw) => dedupeName(sanitizeZipName(raw), used))
}

// --- Binary helpers -----------------------------------------------------------

const LFH_SIG = 0x04034b50
const DD_SIG = 0x08074b50
const CD_SIG = 0x02014b50
const EOCD_SIG = 0x06054b50
const ZIP64_EOCD_SIG = 0x06064b50
const ZIP64_LOCATOR_SIG = 0x07064b50

const FLAG_UTF8 = 1 << 11
const FLAG_DD = 1 << 3
const METHOD_STORE = 0
const VERSION_DEFAULT = 20
const VERSION_ZIP64 = 45

const U32_MAX = 0xffffffff

function u16(v: number): number {
  return v & 0xffff
}
function u32(v: number): number {
  return v & 0xffffffff
}

class Buf {
  private bytes: number[] = []
  u16(v: number): this {
    this.bytes.push(v & 0xff, (v >> 8) & 0xff)
    return this
  }
  u32(v: number): this {
    this.bytes.push(v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >> 24) & 0xff)
    return this
  }
  u64(v: number): this {
    // Sizes/offsets stay under 2^53 in practice (archives are part-bounded).
    const lo = v >>> 0
    const hi = Math.floor(v / 0x100000000) >>> 0
    return this.u32(lo).u32(hi)
  }
  raw(b: Uint8Array): this {
    for (const x of b) this.bytes.push(x)
    return this
  }
  out(): Uint8Array {
    return Uint8Array.from(this.bytes)
  }
}

/** MS-DOS date/time pair for the zip headers. UTC is used for determinism. */
function dosDateTime(d: Date): { time: number; date: number } {
  const year = Math.min(2107, Math.max(1980, d.getUTCFullYear()))
  return {
    time: u16((d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | (d.getUTCSeconds() >> 1)),
    date: u16(((year - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate()),
  }
}

// --- Writer -------------------------------------------------------------------

export interface ZipEntryInput {
  /** Raw file name — sanitized + deduplicated internally (see {@link resolveZipNames}). */
  name: string
  /** Uncompressed size in bytes (must equal the body's byte count). */
  sizeBytes: number
  /** Stored mtime; defaults to "now". */
  modifiedAt?: Date
  body: ReadableStream<Uint8Array>
}

interface CentralRecord {
  nameBytes: Uint8Array
  flags: number
  time: number
  date: number
  crc: number
  sizeBytes: number
  /** True when this entry's size fields needed ZIP64 anywhere. */
  zip64: boolean
  localHeaderOffset: number
}

/**
 * Output-queue capacity in bytes. Production pauses whenever the unread
 * backlog reaches this, so worst-case memory is the high-water mark plus one
 * in-flight body chunk (which a producer controls, not us) — independent of
 * archive size. 512 KiB keeps several body chunks in flight so a draining
 * consumer never starves the producer pipeline, while staying negligible
 * against workerd's 128 MiB isolate even with concurrent archive downloads.
 */
const ZIP_QUEUE_HIGH_WATER_MARK_BYTES = 512 * 1024

// Writer state machine phases, advanced strictly inside pull().
const ST_ENTRY = 0 // pull the next entry off the iterator, emit its local header
const ST_BODY = 1 // stream body chunks of the current entry
const ST_CENTRAL = 2 // emit one central-directory record per step
const ST_EOCD64 = 3 // emit the zip64 end-of-central-directory + locator
const ST_EOCD = 4 // emit the classic end-of-central-directory, then close
const ST_DONE = 5

/**
 * Emit a streaming ZIP from an (async) iterable of entries. Each entry's body
 * is only consumed when the archive reaches it, so callers can hand over a
 * lazy generator that fetches objects on demand — memory stays O(1) no matter
 * how large the archive gets.
 *
 * Backpressure: nothing is produced eagerly. All emission happens inside
 * pull() — a state machine that fills the byte-sized output queue up to its
 * high-water mark and then stops. Entry bodies are only read while the queue
 * has room, so a slow client throttles the R2/fetch fetches feeding the
 * archive all the way up the chain. Cancelling the zip stream cancels the
 * in-flight entry body and the entries iterator, releasing upstream objects.
 * The byte layout is identical to what the previous eager writer emitted —
 * only the pacing changed.
 */
export function zipStore(
  entries: Iterable<ZipEntryInput> | AsyncIterable<ZipEntryInput>,
): ReadableStream<Uint8Array> {
  const iterator =
    Symbol.asyncIterator in entries
      ? entries[Symbol.asyncIterator]()
      : (function* () {
          yield* entries
        })()

  const usedNames = new Set<string>()
  const central: CentralRecord[] = []
  /** Archive byte position — counts exactly what has been enqueued. */
  let offset = 0

  let state = ST_ENTRY
  /** Set by cancel() and fatal errors: the machine stops at the next checkpoint. */
  let stopped = false

  // Current-entry state (ST_BODY only).
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null
  let crc: Crc32 | null = null
  let curNameBytes: Uint8Array | null = null
  let curFlags = 0
  let curTime = 0
  let curDate = 0
  let curSizeBytes = 0
  let curZip64 = false
  let curLocalHeaderOffset = 0

  // Central-directory / end-of-archive state.
  let cdIndex = 0
  let cdStart = 0
  let cdSize = 0
  let needZip64Eocd = false

  /** Release the in-flight body reader and the entries iterator, best-effort. */
  async function releaseUpstream(): Promise<void> {
    const r = reader
    reader = null
    const cleanups: Promise<unknown>[] = []
    if (r !== null) {
      cleanups.push(
        r.cancel().catch(() => {
          /* the body may already be errored — nothing more to do */
        }),
      )
    }
    if (typeof iterator.return === 'function') {
      try {
        cleanups.push(
          Promise.resolve(iterator.return()).catch(() => {
            /* generators throw here when the caller already abandoned them */
          }),
        )
      } catch {
        /* a sync iterator's return() may itself throw — ignore */
      }
    }
    await Promise.all(cleanups)
  }

  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (stopped) return
        const push = (chunk: Uint8Array) => {
          controller.enqueue(chunk)
          offset += chunk.byteLength
        }
        try {
          for (;;) {
            // Checkpoints: cancellation is acted on before any further
            // enqueue, and production pauses while the queue is full.
            if (stopped) return
            const room = controller.desiredSize
            if (room === null || room <= 0) return

            if (state === ST_ENTRY) {
              const next = await iterator.next()
              if (stopped) return
              if (next.done === true) {
                cdStart = offset
                state = ST_CENTRAL
                continue
              }
              const entry = next.value

              const nameBytes = encoder.encode(dedupeName(sanitizeZipName(entry.name), usedNames))
              const sizeBytes = entry.sizeBytes
              const zip64 = sizeBytes >= U32_MAX
              const flags = u16(FLAG_UTF8 | FLAG_DD)
              const { time, date } = dosDateTime(entry.modifiedAt ?? new Date())
              const localHeaderOffset = offset

              // Local file header — crc/sizes zeroed; real values ride in the
              // data descriptor after the body.
              push(
                new Buf()
                  .u32(LFH_SIG)
                  .u16(zip64 ? VERSION_ZIP64 : VERSION_DEFAULT)
                  .u16(flags)
                  .u16(METHOD_STORE)
                  .u16(time)
                  .u16(date)
                  .u32(0)
                  .u32(0)
                  .u32(0)
                  .u16(nameBytes.length)
                  .u16(0)
                  .raw(nameBytes)
                  .out(),
              )

              crc = new Crc32()
              reader = entry.body.getReader()
              curNameBytes = nameBytes
              curFlags = flags
              curTime = time
              curDate = date
              curSizeBytes = sizeBytes
              curZip64 = zip64
              curLocalHeaderOffset = localHeaderOffset
              state = ST_BODY
              continue
            }

            if (state === ST_BODY) {
              const r = reader as ReadableStreamDefaultReader<Uint8Array>
              const activeCrc = crc as Crc32
              const { done, value } = await r.read()
              if (stopped) return
              if (done === true) {
                r.releaseLock()
                reader = null
                const digest = activeCrc.digest()

                // Data descriptor — u64 size fields iff the entry is ZIP64.
                const dd = new Buf().u32(DD_SIG).u32(digest)
                if (curZip64) dd.u64(curSizeBytes).u64(curSizeBytes)
                else dd.u32(curSizeBytes).u32(curSizeBytes)
                push(dd.out())

                central.push({
                  nameBytes: curNameBytes as Uint8Array,
                  flags: curFlags,
                  time: curTime,
                  date: curDate,
                  crc: digest,
                  sizeBytes: curSizeBytes,
                  zip64: curZip64,
                  localHeaderOffset: curLocalHeaderOffset,
                })
                crc = null
                curNameBytes = null
                state = ST_ENTRY
                continue
              }
              // Empty chunks carry no bytes — skip them without enqueueing.
              if (value.byteLength > 0) {
                activeCrc.update(value)
                push(value)
              }
              continue
            }

            if (state === ST_CENTRAL) {
              if (cdIndex < central.length) {
                const rec = central[cdIndex] as CentralRecord
                cdIndex++
                const offset64 = rec.localHeaderOffset >= U32_MAX
                const needs64 = rec.zip64 || offset64
                const extra = needs64
                  ? (() => {
                      const b = new Buf().u16(0x0001)
                      const values: number[] = []
                      if (rec.zip64) values.push(rec.sizeBytes, rec.sizeBytes)
                      if (offset64) values.push(rec.localHeaderOffset)
                      b.u16(values.length * 8)
                      for (const v of values) b.u64(v)
                      return b.out()
                    })()
                  : new Uint8Array(0)

                push(
                  new Buf()
                    .u32(CD_SIG)
                    .u16(VERSION_ZIP64)
                    .u16(needs64 ? VERSION_ZIP64 : VERSION_DEFAULT)
                    .u16(rec.flags)
                    .u16(METHOD_STORE)
                    .u16(rec.time)
                    .u16(rec.date)
                    .u32(rec.crc)
                    .u32(rec.zip64 ? U32_MAX : rec.sizeBytes)
                    .u32(rec.zip64 ? U32_MAX : rec.sizeBytes)
                    .u16(rec.nameBytes.length)
                    .u16(extra.length)
                    .u16(0)
                    .u16(0)
                    .u16(0)
                    .u32(0)
                    .u32(offset64 ? U32_MAX : u32(rec.localHeaderOffset))
                    .raw(rec.nameBytes)
                    .raw(extra)
                    .out(),
                )
                continue
              }
              cdSize = offset - cdStart
              needZip64Eocd =
                central.some((r) => r.zip64) ||
                central.length > 0xffff ||
                cdSize >= U32_MAX ||
                cdStart >= U32_MAX
              state = needZip64Eocd ? ST_EOCD64 : ST_EOCD
              continue
            }

            if (state === ST_EOCD64) {
              const zip64EocdOffset = offset
              push(
                new Buf()
                  .u32(ZIP64_EOCD_SIG)
                  .u64(44)
                  .u16(VERSION_ZIP64)
                  .u16(VERSION_ZIP64)
                  .u32(0)
                  .u32(0)
                  .u64(central.length)
                  .u64(central.length)
                  .u64(cdSize)
                  .u64(cdStart)
                  .out(),
              )
              push(new Buf().u32(ZIP64_LOCATOR_SIG).u32(0).u64(zip64EocdOffset).u32(1).out())
              state = ST_EOCD
              continue
            }

            if (state === ST_EOCD) {
              push(
                new Buf()
                  .u32(EOCD_SIG)
                  .u16(0)
                  .u16(0)
                  .u16(needZip64Eocd ? 0xffff : u16(central.length))
                  .u16(needZip64Eocd ? 0xffff : u16(central.length))
                  .u32(needZip64Eocd ? U32_MAX : u32(cdSize))
                  .u32(needZip64Eocd ? U32_MAX : u32(cdStart))
                  .u16(0)
                  .out(),
              )
              controller.close()
              state = ST_DONE
              return
            }

            return // ST_DONE
          }
        } catch (err) {
          stopped = true
          await releaseUpstream()
          try {
            controller.error(err)
          } catch {
            /* already closed/cancelled — nothing to signal */
          }
        }
      },
      async cancel() {
        stopped = true
        await releaseUpstream()
      },
    },
    {
      highWaterMark: ZIP_QUEUE_HIGH_WATER_MARK_BYTES,
      size: (chunk) => chunk.byteLength,
    },
  )
}

/**
 * Exact archive byte size — for Content-Length and the UI's size labels. Runs
 * the same name resolution the writer does (sanitize + dedupe in order), so
 * the result can't drift. Throws nothing; assumes inputs match what the writer
 * will see (same order).
 */
export function zipPlannedSize(entries: { name: string; sizeBytes: number }[]): number {
  const used = new Set<string>()
  let offset = 0 // also the central-directory offset once the loop ends
  let cd = 0
  let anyZip64 = false
  for (const e of entries) {
    const nameLen = encoder.encode(dedupeName(sanitizeZipName(e.name), used)).length
    const zip64 = e.sizeBytes >= U32_MAX
    if (zip64) anyZip64 = true
    const localHeaderOffset = offset
    offset += 30 + nameLen + e.sizeBytes + (zip64 ? 24 : 16)
    const offset64 = localHeaderOffset >= U32_MAX
    // zip64 extra block: 4-byte header + 8 per stored value. Order is fixed
    // (usize, csize, offset) and only fields that needed the sentinel appear.
    const extraLen = zip64 && offset64 ? 28 : zip64 ? 20 : offset64 ? 12 : 0
    cd += 46 + nameLen + extraLen
  }
  const dataEnd = offset
  const needZip64Eocd = anyZip64 || entries.length > 0xffff || cd >= U32_MAX || dataEnd >= U32_MAX
  return dataEnd + cd + (needZip64Eocd ? 56 + 20 : 0) + 22
}
