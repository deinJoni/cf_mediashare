/**
 * Golden/interoperability tests: archives written by zipStore must be readable
 * by an independent ZIP implementation — Python's stdlib `zipfile` — not just
 * by our own parser. Python 3 ships on macOS and ubuntu-latest CI runners.
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { zipStore, type ZipEntryInput } from './zip.js'

const enc = new TextEncoder()

function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes)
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

function entry(name: string, content: string): ZipEntryInput {
  const bytes = enc.encode(content)
  return {
    name,
    sizeBytes: bytes.byteLength,
    modifiedAt: new Date('2024-03-15T10:30:00Z'),
    body: streamOf(bytes),
  }
}

interface PythonZipEntry {
  filename: string
  crc: number
  size: number
  content_b64: string
}

/** Read an archive with Python's zipfile; returns null when python3 is missing. */
function readWithPython(zipBytes: Uint8Array): { entries: PythonZipEntry[] } {
  const dir = mkdtempSync(join(tmpdir(), 'zipgolden-'))
  try {
    const zipPath = join(dir, 'test.zip')
    writeFileSync(zipPath, zipBytes)
    const script = `
import base64, json, sys, zipfile
out = []
with zipfile.ZipFile(sys.argv[1]) as zf:
    bad = zf.testzip()
    if bad is not None:
        print(json.dumps({"error": f"CRC mismatch in {bad}"}))
        sys.exit(0)
    for info in zf.infolist():
        out.append({
            "filename": info.filename,
            "crc": info.CRC,
            "size": info.file_size,
            "content_b64": base64.b64encode(zf.read(info)).decode(),
        })
print(json.dumps({"entries": out}))
`
    const raw = execFileSync('python3', ['-c', script, zipPath], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return JSON.parse(raw.trim().split('\n').pop() as string)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function golden(entries: ZipEntryInput[]): Promise<{ entries: PythonZipEntry[] }> {
  return readWithPython(await collect(zipStore(entries)))
}

describe('zipStore ↔ Python zipfile interop', () => {
  it('python3 is available for the golden tests', () => {
    expect(() => execFileSync('python3', ['--version'], { stdio: 'pipe' })).not.toThrow()
  })

  it('reads an empty archive as empty', async () => {
    const result = await golden([])
    expect(result.entries).toEqual([])
  })

  it('round-trips a single file with correct content and CRC', async () => {
    const result = await golden([entry('hello.txt', 'hello zip world')])
    expect(result.entries).toHaveLength(1)
    const e = result.entries[0]!
    expect(e.filename).toBe('hello.txt')
    expect(e.size).toBe(15)
    expect(e.crc).toBe(0xdac2895d)
    expect(Buffer.from(e.content_b64, 'base64').toString()).toBe('hello zip world')
  })

  it('round-trips multiple files in order (zipfile validates each CRC on read)', async () => {
    const result = await golden([
      entry('a.txt', 'first file'),
      entry('b/nested.txt', 'nested file content'),
      entry('c.bin', '\x00\x01\x02 binary-ish'),
    ])
    expect(result.entries.map((e) => e.filename)).toEqual(['a.txt', 'b/nested.txt', 'c.bin'])
    const contents = result.entries.map((e) => Buffer.from(e.content_b64, 'base64').toString())
    expect(contents).toEqual(['first file', 'nested file content', '\x00\x01\x02 binary-ish'])
  })

  it('round-trips unicode entry names as UTF-8', async () => {
    const result = await golden([entry('münchen Überall.jpg', 'unicode name')])
    expect(result.entries[0]!.filename).toBe('münchen Überall.jpg')
  })

  it('applies sanitization and dedupe exactly as resolveZipNames predicts', async () => {
    const result = await golden([
      entry('a<b.jpg', 'one'),
      entry('a>b.jpg', 'two'),
      entry('a>b.jpg', 'three'),
    ])
    expect(result.entries.map((e) => e.filename)).toEqual(['a_b.jpg', 'a_b (2).jpg', 'a_b (3).jpg'])
    const sizes = result.entries.map((e) => e.size)
    expect(sizes).toEqual([3, 3, 5])
  })

  it('round-trips zero-byte files', async () => {
    const result = await golden([entry('empty.bin', ''), entry('full.bin', 'x')])
    expect(result.entries[0]!.size).toBe(0)
    expect(result.entries[1]!.size).toBe(1)
  })

  it('round-trips a larger file unchanged (256 KiB pattern)', async () => {
    const big = 'abc123\n'.repeat(37449) // ~256 KiB of compressible-ish text
    const result = await golden([entry('big.txt', big)])
    const back = Buffer.from(result.entries[0]!.content_b64, 'base64').toString()
    expect(back).toBe(big)
  })

  it('reports no CRC errors across a mixed archive (zipfile.testzip)', async () => {
    // readWithPython already runs testzip() and would surface {"error": ...}
    const result = await golden([
      entry('x.txt', 'x'.repeat(1000)),
      entry('y/z.txt', 'nested'),
      entry('empty', ''),
    ])
    expect((result as { error?: string }).error).toBeUndefined()
    expect(result.entries).toHaveLength(3)
  })
})
