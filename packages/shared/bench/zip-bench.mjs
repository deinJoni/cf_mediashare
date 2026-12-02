#!/usr/bin/env node
/**
 * ZIP writer benchmark — CPU / wall time / memory for representative archive
 * shapes. Not part of any build or test run; invoke explicitly:
 *
 *   node packages/shared/bench/zip-bench.mjs [--quick]
 *
 * The library is TypeScript consumed as source (`exports` points at src), so
 * the script first transpiles `src` with the repo's own tsc into a temp dir
 * (type erasure only — `--noCheck`) and imports the output. What is measured
 * is exactly what the worker and the browser execute.
 *
 * CPU time is reported from process.cpuUsage() — the closest node proxy for
 * the Workers per-request CPU budget (free plan: 10 ms; paid: 30 s default,
 * 5 min max via `limits.cpu_ms`).
 *
 * Memory is sampled as peak heapUsed/rss delta while streaming archives of
 * very different sizes: a bounded-memory writer shows flat memory independent
 * of archive size. The script re-execs itself with --expose-gc for stable
 * heap numbers.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '../../..')
const quick = process.argv.includes('--quick')

// --- re-exec with --expose-gc for stable memory measurements ------------------
if (typeof globalThis.gc !== 'function') {
  const child = spawnSync(
    process.execPath,
    ['--expose-gc', fileURLToPath(import.meta.url), ...process.argv.slice(2)],
    {
      stdio: 'inherit',
    },
  )
  process.exit(child.status ?? 0)
}

// --- compile the library ------------------------------------------------------
const tmp = mkdtempSync(join(tmpdir(), 'zip-bench-'))
writeFileSync(join(tmp, 'package.json'), '{"type":"module"}')
const tscBin = join(repoRoot, 'node_modules', '.bin', 'tsc')
execFileSync(
  tscBin,
  [
    '--noCheck',
    '--module',
    'nodenext',
    '--moduleResolution',
    'nodenext',
    '--target',
    'es2022',
    '--skipLibCheck',
    '--outDir',
    tmp,
    join(here, '../src/zip.ts'),
  ],
  { stdio: ['ignore', 'pipe', 'inherit'] },
)
// ZIP_SRC env var overrides the zip.ts path for before/after comparisons with
// identical harness behavior. The file's relative imports must resolve, so
// extract historic revisions next to copies of constants.ts/types.ts, e.g.:
//   cd /tmp && mkdir zipold && cd zipold && echo '{"type":"module"}' > package.json \
//   && git -C <repo> show HEAD~1:packages/shared/src/zip.ts > zip.ts \
//   && cp <repo>/packages/shared/src/{constants,types}.ts .
//   ZIP_SRC=/tmp/zipold/zip.ts node packages/shared/bench/zip-bench.mjs
const zipSrc = process.env.ZIP_SRC ?? join(here, '../src/zip.ts')
const zipOutName = zipSrc.endsWith('zip.ts') ? zipSrc.replace(/\.ts$/, '.js') : 'zip.js'
execFileSync(
  tscBin,
  [
    '--noCheck',
    '--module',
    'nodenext',
    '--moduleResolution',
    'nodenext',
    '--target',
    'es2022',
    '--skipLibCheck',
    '--outDir',
    tmp,
    zipSrc,
  ],
  { stdio: ['ignore', 'pipe', 'inherit'] },
)
const { Crc32, zipStore, zipPlannedSize } = await import(
  pathToFileURL(join(tmp, zipOutName.split('/').pop())).href
)

// --- helpers ------------------------------------------------------------------
const MiB = 1024 * 1024
const GiB = 1024 * MiB

function fmtMiBPerSec(bytes, ms) {
  return ((bytes / MiB / ms) * 1000).toFixed(0) + ' MiB/s'
}
function fmtMs(ms) {
  return ms >= 1000 ? (ms / 1000).toFixed(2) + ' s' : ms.toFixed(0) + ' ms'
}

/**
 * Freshly-allocated chunks, like real R2/fetch bodies deliver: reusing one
 * buffer would make queued bytes invisible to memory measurement. Each chunk
 * is written densely enough to commit its pages (zero-filled calloc memory
 * would otherwise be lazy and undercount rss) without paying for a full fill.
 */
function bodyStream(totalBytes, chunkBytes = 256 * 1024) {
  let remaining = totalBytes
  return new ReadableStream({
    pull(c) {
      if (remaining <= 0) {
        c.close()
        return
      }
      const n = Math.min(chunkBytes, remaining)
      remaining -= n
      const chunk = new Uint8Array(n)
      for (let i = 0; i < n; i += 1024) chunk[i] = (i >>> 10) & 0xff
      c.enqueue(chunk)
    },
  })
}

async function drain(stream) {
  const reader = stream.getReader()
  let bytes = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    bytes += value.byteLength
  }
  return bytes
}

/**
 * Drain variant for memory measurement: yields to macrotasks every few MiB so
 * the sampler's timer and gc cycles actually run (a tight microtask drain
 * starves both, making memory invisible no matter how large it grows). Costs
 * throughput — never use it for cpu numbers.
 */
async function drainYielding(stream) {
  const reader = stream.getReader()
  let bytes = 0
  let sinceYield = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    bytes += value.byteLength
    sinceYield += value.byteLength
    if (sinceYield >= 4 * MiB) {
      sinceYield = 0
      await new Promise((r) => setTimeout(r, 0))
    }
  }
  return bytes
}

function makeEntries(count, sizeEach) {
  return Array.from({ length: count }, (_, i) => ({
    name: `file-${String(i).padStart(4, '0')}.bin`,
    sizeBytes: sizeEach,
    modifiedAt: new Date('2024-03-15T10:30:00Z'),
    body: bodyStream(sizeEach),
  }))
}

/**
 * Timing measurement — no GC interference, so cpuUsage stays attributable to
 * the workload itself. Used for the throughput scenarios.
 */
async function measured(fn) {
  const cpu0 = process.cpuUsage()
  const t0 = process.hrtime.bigint()
  const result = await fn()
  const wallMs = Number(process.hrtime.bigint() - t0) / 1e6
  const cpu = process.cpuUsage(cpu0)
  const cpuMs = (cpu.user + cpu.system) / 1000
  return { result, wallMs, cpuMs }
}

/**
 * Memory measurement — peak rss/external deltas while fn runs, sampled right
 * after forced GC cycles. Uint8Array backing stores live outside the V8 heap,
 * so heapUsed alone would miss them. Without forced collection, consumed-but-
 * unfreed backing stores masquerade as queue depth (GC lag is not memory
 * pressure); what survives a GC is genuinely live — for a writer without
 * backpressure that is the entire produced-minus-consumed backlog. GC cost
 * dominates any cpu measurement, so this reports memory only.
 */
async function measuredMemory(fn) {
  globalThis.gc()
  await new Promise((r) => setTimeout(r, 20)) // let pending frees settle before baselining
  globalThis.gc()
  const base = process.memoryUsage()
  let peakRss = 0
  let peakExternal = 0
  const timer = setInterval(() => {
    globalThis.gc()
    const m = process.memoryUsage()
    peakRss = Math.max(peakRss, m.rss - base.rss)
    peakExternal = Math.max(peakExternal, m.external - base.external)
  }, 25)
  const result = await fn()
  clearInterval(timer)
  globalThis.gc()
  return { result, peakRss, peakExternal }
}

function reportMemory(label, m) {
  console.log(
    `    peak rss growth ${(m.peakRss / MiB).toFixed(1)} MiB, peak external growth ${(m.peakExternal / MiB).toFixed(1)} MiB  [${label}]`,
  )
}

// --- benchmark 1: CRC32 throughput ---------------------------------------------
console.log('\n=== CRC32 throughput (64 KiB incremental chunks) ===')
{
  const total = quick ? 64 * MiB : 256 * MiB
  const chunk = new Uint8Array(64 * 1024)
  for (let i = 0; i < chunk.length; i++) chunk[i] = i & 0xff
  // warmup (JIT)
  const warm = new Crc32()
  for (let i = 0; i < 16; i++) warm.update(chunk)
  warm.digest()

  const m = await measured(async () => {
    const crc = new Crc32()
    let fed = 0
    while (fed < total) {
      crc.update(chunk)
      fed += chunk.length
    }
    return crc.digest()
  })
  console.log(
    `    ${total / MiB} MiB in ${fmtMs(m.wallMs)} wall / ${fmtMs(m.cpuMs)} cpu → ${fmtMiBPerSec(total, m.cpuMs)}`,
  )
  const gibPart = 0xf0000000 // ARCHIVE_PART_MAX_BYTES ≈ 3.75 GiB
  const projected = (gibPart / total) * m.cpuMs
  console.log(`    → projected pure-CRC CPU for a max-size 3.75 GiB part: ${fmtMs(projected)}`)
}

// --- benchmark 2: end-to-end zipStore streaming ---------------------------------
async function benchZip(label, entries, totalBytes) {
  console.log(`\n=== end-to-end zipStore: ${label} ===`)
  const planned = zipPlannedSize(entries.map((e) => ({ name: e.name, sizeBytes: e.sizeBytes })))
  const m = await measured(async () => drain(zipStore(entries)))
  const mib = totalBytes / MiB
  console.log(
    `    ${mib.toFixed(0)} MiB across ${entries.length} entr${entries.length === 1 ? 'y' : 'ies'}: ` +
      `${fmtMs(m.wallMs)} wall / ${fmtMs(m.cpuMs)} cpu → ${fmtMiBPerSec(totalBytes, m.cpuMs)}`,
  )
  console.log(`    emitted ${m.result} bytes (planned ${planned}, exact: ${m.result === planned})`)
  console.log(`    cpu cost per GiB streamed: ${fmtMs((m.cpuMs / totalBytes) * GiB)} cpu/GiB`)
  return m
}

// few large files
await benchZip('few large files, 4 × 64 MiB = 256 MiB', makeEntries(4, 64 * MiB), 4 * 64 * MiB)

// many small files (the ARCHIVE_PART_MAX_ITEMS shape)
await benchZip(
  'many small files, 500 × 512 KiB = 256 MiB',
  makeEntries(500, 512 * 1024),
  500 * 512 * 1024,
)

if (!quick) {
  // GiB-scale single original — the zip64-irrelevant but CPU-dominant case
  await benchZip('single 1 GiB file', makeEntries(1, GiB), GiB)

  // memory boundedness contrast: tiny vs large archive must cost the same memory
  console.log('\n=== memory boundedness contrast (16 MiB vs 1 GiB archive, forced-GC samples) ===')
  const small = await measuredMemory(async () => drainYielding(zipStore(makeEntries(1, 16 * MiB))))
  reportMemory('16 MiB archive', small)
  const large = await measuredMemory(async () => drainYielding(zipStore(makeEntries(1, GiB))))
  reportMemory('1 GiB archive', large)
}

// --- benchmark 3: slow-consumer memory behavior --------------------------------
// The core backpressure scenario: a fast producer (local stream) meets a client
// draining at ~20 MiB/s. A writer without backpressure buffers produced-minus-
// consumed bytes without bound; a bounded writer stays flat. We only need the
// transient, so the stream is cancelled after ~2.5 s instead of fully drained.
// The produced-minus-consumed backlog is tracked by counters — GC-independent
// ground truth — alongside the forced-GC memory samples.
{
  console.log('\n=== slow consumer (throttled to ~20 MiB/s) over a 256 MiB archive ===')
  const totalBytes = 256 * MiB
  const rate = 20 * MiB // bytes per second the "client" drains at

  const stats = { produced: 0 }
  let remaining = totalBytes
  const body = new ReadableStream({
    pull(c) {
      if (remaining <= 0) {
        c.close()
        return
      }
      const n = Math.min(256 * 1024, remaining)
      remaining -= n
      stats.produced += n
      const chunk = new Uint8Array(n)
      for (let i = 0; i < n; i += 1024) chunk[i] = (i >>> 10) & 0xff
      c.enqueue(chunk)
    },
  })
  const entries = [
    {
      name: 'big.bin',
      sizeBytes: totalBytes,
      modifiedAt: new Date('2024-03-15T10:30:00Z'),
      body,
    },
  ]

  let maxBacklog = 0
  const m = await measuredMemory(async () => {
    const reader = zipStore(entries).getReader()
    const t0 = performance.now()
    let consumed = 0
    for (;;) {
      if (performance.now() - t0 > 2500) break // transient measured; stop the experiment
      const { done, value } = await reader.read()
      if (done) break
      consumed += value.byteLength
      maxBacklog = Math.max(maxBacklog, stats.produced - consumed)
      // pace the consumer: sleep so that elapsed >= consumed / rate
      const targetElapsed = (consumed / rate) * 1000
      const lag = targetElapsed - (performance.now() - t0)
      if (lag > 0) await new Promise((r) => setTimeout(r, lag))
    }
    await reader.cancel().catch(() => {})
    return consumed
  })
  console.log(
    `    consumed ${(m.result / MiB).toFixed(1)} MiB of 256 MiB before cancel\n` +
      `    max produced-minus-consumed backlog: ${(maxBacklog / MiB).toFixed(2)} MiB ` +
      `(bounded writer: ~0.5-1 MiB; unbounded: tens to hundreds of MiB)\n` +
      `    peak rss growth ${(m.peakRss / MiB).toFixed(1)} MiB, peak external growth ${(m.peakExternal / MiB).toFixed(1)} MiB`,
  )
}

rmSync(tmp, { recursive: true, force: true })
console.log('\ndone')
