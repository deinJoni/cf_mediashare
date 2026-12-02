import assert from 'node:assert/strict'
import test from 'node:test'
import {
  accessServiceHeaders,
  evaluateHealthResponse,
  fetchHealth,
  healthPayloadErrors,
  inferredWorkersDevUrl,
  normalizeBaseUrl,
  parseSmokeArgs,
  resolveSmokeBaseUrl,
} from './deploy-smoke.mjs'

test('normalizeBaseUrl accepts an origin and strips trailing slashes', () => {
  assert.equal(normalizeBaseUrl('https://photos.example.com/'), 'https://photos.example.com')
  assert.equal(normalizeBaseUrl('http://localhost:8787'), 'http://localhost:8787')
})

test('normalizeBaseUrl rejects non-origin or unsafe URLs', () => {
  for (const value of [
    '',
    'not-a-url',
    'ftp://photos.example.com',
    'http://photos.example.com',
    'https://user:pass@photos.example.com',
    'https://photos.example.com/api',
    'https://photos.example.com/?x=1',
    'https://photos.example.com/#frag',
  ]) {
    assert.throws(() => normalizeBaseUrl(value), undefined, value)
  }
})

test('parseSmokeArgs supports flags, positional URL, and timeout', () => {
  assert.deepEqual(
    parseSmokeArgs([
      '--url',
      'https://photos.example.com',
      '--expect-version',
      '1+x',
      '--timeout-ms',
      '2500',
    ]),
    {
      url: 'https://photos.example.com',
      expectVersion: '1+x',
      timeoutMs: 2500,
      help: false,
    },
  )
  assert.deepEqual(parseSmokeArgs(['https://photos.example.com']).url, 'https://photos.example.com')
  assert.deepEqual(
    parseSmokeArgs(['--url=https://photos.example.com']).url,
    'https://photos.example.com',
  )
})

test('parseSmokeArgs rejects contradictory or malformed input', () => {
  assert.throws(() => parseSmokeArgs(['--url', 'https://x.example', 'https://y.example']), /either/)
  assert.throws(() => parseSmokeArgs(['--timeout-ms', '0']), /positive integer/)
  assert.throws(() => parseSmokeArgs(['--bogus']), /Unknown option/)
  assert.throws(() => parseSmokeArgs(['https://x.example', 'https://y.example']), /at most one/)
})

test('inferredWorkersDevUrl uses the wrangler worker name', () => {
  assert.equal(inferredWorkersDevUrl('cf-mediashare'), 'https://cf-mediashare.workers.dev')
  assert.throws(() => inferredWorkersDevUrl('bad_name'), /invalid Worker name/)
})

test('resolveSmokeBaseUrl prefers explicit URLs over the inferred worker-name URL', () => {
  const config = { name: 'cf-mediashare' }
  assert.deepEqual(
    resolveSmokeBaseUrl({ cliUrl: 'https://photos.example.com/', env: {}, config }),
    {
      baseUrl: 'https://photos.example.com',
      inferred: false,
      source: 'explicit URL',
    },
  )
  assert.deepEqual(
    resolveSmokeBaseUrl({
      cliUrl: undefined,
      env: { CF_MEDIASHARE_SMOKE_URL: 'https://env.example.com' },
      config,
    }).baseUrl,
    'https://env.example.com',
  )
  assert.deepEqual(resolveSmokeBaseUrl({ cliUrl: undefined, env: {}, config }), {
    baseUrl: 'https://cf-mediashare.workers.dev',
    inferred: true,
    source: 'worker name "cf-mediashare"',
  })
})

test('accessServiceHeaders requires the service-token pair', () => {
  assert.deepEqual(accessServiceHeaders({}), {})
  assert.deepEqual(
    accessServiceHeaders({ CF_ACCESS_CLIENT_ID: 'id', CF_ACCESS_CLIENT_SECRET: 'secret' }),
    { 'CF-Access-Client-Id': 'id', 'CF-Access-Client-Secret': 'secret' },
  )
  assert.throws(() => accessServiceHeaders({ CF_ACCESS_CLIENT_ID: 'id' }), /both/)
})

test('healthPayloadErrors accepts the health contract and tolerates additive fields', () => {
  assert.deepEqual(
    healthPayloadErrors({
      ok: true,
      service: 'cf-mediashare',
      version: '1+x',
      commit: '94b891ae7e73b75f7e3d7f9ed1189e3f0f62f167',
      extra: 1,
    }),
    [],
  )
})

test('healthPayloadErrors pinpoints missing version/commit fields', () => {
  const errors = healthPayloadErrors({ ok: true, service: 'cf-mediashare' })
  assert.ok(errors.some((error) => error.includes('version')))
  assert.ok(errors.some((error) => error.includes('commit')))
})

test('evaluateHealthResponse accepts a 200 JSON health body', () => {
  const result = evaluateHealthResponse({
    status: 200,
    contentType: 'application/json; charset=utf-8',
    body: JSON.stringify({
      ok: true,
      service: 'cf-mediashare',
      version: '0.0.0+94b891a',
      commit: '94b891ae7e73b75f7e3d7f9ed1189e3f0f62f167',
    }),
  })
  assert.deepEqual(result.errors, [])
  assert.equal(result.payload.version, '0.0.0+94b891a')
})

test('evaluateHealthResponse rejects unstamped fallback values', () => {
  const result = evaluateHealthResponse({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ ok: true, service: 'cf-mediashare', version: 'dev', commit: 'unknown' }),
  })
  assert.ok(result.errors.some((error) => error.includes('unstamped fallback')))
  assert.ok(result.errors.some((error) => error.includes('unknown fallback')))
})

test('evaluateHealthResponse reports status, content-type, and malformed JSON failures', () => {
  const result = evaluateHealthResponse({ status: 302, contentType: 'text/html', body: '<html>' })
  assert.ok(result.errors.some((error) => error.includes('HTTP 200')))
  assert.ok(result.errors.some((error) => error.includes('JSON content type')))
  assert.ok(result.errors.some((error) => error.includes('valid JSON')))
})

test('evaluateHealthResponse rejects valid JSON that is not the health object', () => {
  const result = evaluateHealthResponse({
    status: 200,
    contentType: 'application/json',
    body: 'null',
  })
  assert.ok(result.errors.some((error) => error.includes('not a JSON object')))
})

test('fetchHealth uses manual redirects and evaluates the response', async () => {
  const calls = []
  const result = await fetchHealth('https://photos.example.com', {
    timeoutMs: 1000,
    headers: { 'x-test': 'yes' },
    fetchImpl: async (url, init) => {
      calls.push([url, init])
      return {
        status: 200,
        headers: { get: (name) => (name === 'content-type' ? 'application/json' : null) },
        text: async () =>
          JSON.stringify({ ok: true, service: 'cf-mediashare', version: 'v', commit: 'c' }),
      }
    },
  })
  assert.equal(result.errors.length, 0)
  assert.equal(calls[0][0], 'https://photos.example.com/api/health')
  assert.equal(calls[0][1].redirect, 'manual')
  assert.equal(calls[0][1].headers['x-test'], 'yes')
})
