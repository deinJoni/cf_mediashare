#!/usr/bin/env node
/**
 * Post-deploy smoke check for the public Worker health endpoint.
 *
 * The check is intentionally small and dependency-free: HTTP 200, JSON content,
 * the health contract shape, and a build stamp rather than the dev/unknown
 * fallbacks. Authenticated product
 * flows still need browser verification because Cloudflare Access is the outer
 * login gate (or an Access service token for a deliberately automated probe).
 */
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  extractConfigValues,
  localConfigPath,
  readConfig,
  templateConfigPath,
} from './setup/config-utils.mjs'

export const DEFAULT_TIMEOUT_MS = 10_000

const USAGE = `Usage:
  node scripts/deploy-smoke.mjs [--url https://photos.example.com] [--expect-version VERSION] [--timeout-ms 10000]

Base URL resolution order:
  1. --url (or one positional URL)
  2. CF_MEDIASHARE_SMOKE_URL / SMOKE_BASE_URL
  3. https://<worker-name>.workers.dev inferred from wrangler.jsonc

Note: real workers.dev URLs normally include the account subdomain
(https://<worker-name>.<subdomain>.workers.dev), and wrangler.jsonc does not
store that subdomain. Prefer --url or CF_MEDIASHARE_SMOKE_URL for repeatable checks.
https is required except for loopback dev-server smoke tests, especially when
Access service-token headers are configured.

Optional Access service token env vars for an Access-protected monitor path:
  CF_ACCESS_CLIENT_ID + CF_ACCESS_CLIENT_SECRET
`

export function normalizeBaseUrl(value) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error('Base URL must be a non-empty http(s) URL')
  }
  let url
  try {
    url = new URL(value.trim())
  } catch {
    throw new Error(`Base URL is not a valid URL: ${value}`)
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error(`Base URL must use http or https: ${value}`)
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.protocol === 'http:' && !loopback) {
    throw new Error('Base URL must use https except when smoke-testing a loopback dev server')
  }
  if (url.username || url.password) throw new Error('Base URL must not contain credentials')
  if (url.search || url.hash)
    throw new Error('Base URL must not contain a query string or fragment')
  if (url.pathname !== '/') {
    throw new Error('Base URL must be the deployment origin, without a path')
  }
  return url.origin
}

export function parseSmokeArgs(argv) {
  const result = {
    url: undefined,
    expectVersion: undefined,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    help: false,
  }
  const positional = []

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--') continue
    if (arg === '--help' || arg === '-h') {
      result.help = true
      continue
    }
    if (arg === '--url' || arg === '--expect-version' || arg === '--timeout-ms') {
      const value = argv[i + 1]
      if (!value || value.startsWith('--')) throw new Error(`${arg} requires a value`)
      i++
      if (arg === '--url') result.url = value
      if (arg === '--expect-version') result.expectVersion = value
      if (arg === '--timeout-ms') {
        result.timeoutMs = Number(value)
        if (!Number.isInteger(result.timeoutMs) || result.timeoutMs <= 0) {
          throw new Error('--timeout-ms must be a positive integer')
        }
      }
      continue
    }
    if (arg.startsWith('--url=')) {
      result.url = arg.slice('--url='.length)
      if (!result.url) throw new Error('--url requires a value')
      continue
    }
    if (arg.startsWith('--expect-version=')) {
      result.expectVersion = arg.slice('--expect-version='.length)
      if (!result.expectVersion) throw new Error('--expect-version requires a value')
      continue
    }
    if (arg.startsWith('--timeout-ms=')) {
      result.timeoutMs = Number(arg.slice('--timeout-ms='.length))
      if (!Number.isInteger(result.timeoutMs) || result.timeoutMs <= 0) {
        throw new Error('--timeout-ms must be a positive integer')
      }
      continue
    }
    if (arg.startsWith('-')) throw new Error(`Unknown option: ${arg}`)
    positional.push(arg)
  }

  if (positional.length > 1) throw new Error('Pass at most one positional base URL')
  if (positional[0]) {
    if (result.url) throw new Error('Pass the base URL either positionally or with --url, not both')
    result.url = positional[0]
  }
  return result
}

export function inferredWorkersDevUrl(workerName) {
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(workerName)) {
    throw new Error(`Cannot infer a workers.dev URL from invalid Worker name "${workerName}"`)
  }
  return `https://${workerName}.workers.dev`
}

export function resolveSmokeBaseUrl({ cliUrl, env = {}, config }) {
  const explicit = cliUrl || env.CF_MEDIASHARE_SMOKE_URL || env.SMOKE_BASE_URL
  if (explicit) {
    return { baseUrl: normalizeBaseUrl(explicit), inferred: false, source: 'explicit URL' }
  }
  const workerName = extractConfigValues(config).workerName
  if (!workerName) throw new Error('wrangler config does not contain a Worker name')
  return {
    baseUrl: normalizeBaseUrl(inferredWorkersDevUrl(workerName)),
    inferred: true,
    source: `worker name "${workerName}"`,
  }
}

export function loadSmokeConfig({
  localPath = localConfigPath,
  templatePath = templateConfigPath,
} = {}) {
  const path = existsSync(localPath) ? localPath : templatePath
  return { config: readConfig(path).config, path }
}

export function accessServiceHeaders(env = {}) {
  const id = env.CF_ACCESS_CLIENT_ID
  const secret = env.CF_ACCESS_CLIENT_SECRET
  if (!id && !secret) return {}
  if (!id || !secret) {
    throw new Error(
      'CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET must either both be set or both be unset',
    )
  }
  return {
    'CF-Access-Client-Id': id,
    'CF-Access-Client-Secret': secret,
  }
}

export function healthPayloadErrors(payload) {
  const errors = []
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return ['response body is not a JSON object']
  }
  if (payload.ok !== true) errors.push('expected ok to be true')
  if (payload.service !== 'cf-mediashare') errors.push('expected service to be "cf-mediashare"')
  if (typeof payload.version !== 'string' || payload.version.trim() === '') {
    errors.push('expected a non-empty version string')
  } else if (payload.version === 'dev') {
    errors.push('version is the unstamped fallback "dev"')
  }
  if (typeof payload.commit !== 'string' || payload.commit.trim() === '') {
    errors.push('expected a non-empty commit string')
  } else if (payload.commit === 'unknown') {
    errors.push('commit is the unknown fallback')
  }
  return errors
}

export function evaluateHealthResponse({ status, contentType, body }) {
  const errors = []
  if (status !== 200) errors.push(`expected HTTP 200, got ${status}`)
  if (
    !String(contentType ?? '')
      .toLowerCase()
      .includes('application/json')
  ) {
    errors.push(`expected a JSON content type, got ${contentType || '(none)'}`)
  }

  let payload = null
  let parsedJson = false
  try {
    payload = JSON.parse(body)
    parsedJson = true
  } catch {
    errors.push('response body is not valid JSON')
  }
  if (parsedJson) errors.push(...healthPayloadErrors(payload))
  return { errors, payload }
}

export async function fetchHealth(
  baseUrl,
  { timeoutMs = DEFAULT_TIMEOUT_MS, headers = {}, fetchImpl = fetch } = {},
) {
  const response = await fetchImpl(`${baseUrl}/api/health`, {
    headers: { accept: 'application/json', ...headers },
    redirect: 'manual',
    signal: AbortSignal.timeout(timeoutMs),
  })
  const body = await response.text()
  const evaluated = evaluateHealthResponse({
    status: response.status,
    contentType: response.headers.get('content-type'),
    body,
  })
  return { ...evaluated, status: response.status }
}

function printUsage() {
  process.stdout.write(USAGE)
}

async function main() {
  let options
  try {
    options = parseSmokeArgs(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`✗ ${error.message}\n\n${USAGE}`)
    process.exitCode = 2
    return
  }
  if (options.help) {
    printUsage()
    return
  }

  let resolved
  let accessHeaders
  try {
    const { config, path } = loadSmokeConfig()
    resolved = resolveSmokeBaseUrl({ cliUrl: options.url, env: process.env, config })
    accessHeaders = accessServiceHeaders(process.env)
    if (resolved.inferred) {
      process.stdout.write(
        `! inferred ${resolved.baseUrl} from ${resolved.source} in ${path}\n` +
          '  workers.dev URLs usually include the account subdomain; pass --url or set ' +
          'CF_MEDIASHARE_SMOKE_URL when this guess is wrong.\n',
      )
    }
  } catch (error) {
    process.stderr.write(`✗ smoke configuration failed: ${error.message}\n`)
    process.exitCode = 2
    return
  }

  process.stdout.write(`› GET ${resolved.baseUrl}/api/health\n`)
  let result
  try {
    result = await fetchHealth(resolved.baseUrl, {
      timeoutMs: options.timeoutMs,
      headers: accessHeaders,
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(
      `✗ smoke request failed before a response was received: ${message}\n` +
        '  Check the URL, DNS, network access, and whether the Worker is deployed.\n',
    )
    process.exitCode = 1
    return
  }

  if (options.expectVersion && result.payload?.version !== options.expectVersion) {
    result.errors.push(
      `expected version ${options.expectVersion}, got ${result.payload?.version ?? '(unparseable response)'}`,
    )
  }

  if (result.errors.length > 0) {
    process.stderr.write(`✗ smoke check failed for ${resolved.baseUrl}/api/health\n`)
    for (const error of result.errors) process.stderr.write(`  - ${error}\n`)
    if (
      (result.status >= 300 && result.status < 400) ||
      result.status === 401 ||
      result.status === 403
    ) {
      process.stderr.write(
        '  The response looks like an outer Cloudflare Access challenge. /api/health is intentionally\n' +
          '  public inside the Worker; if your Access application intercepts it, either use an Access\n' +
          '  service token via CF_ACCESS_CLIENT_ID/CF_ACCESS_CLIENT_SECRET or verify the authenticated\n' +
          '  flow manually in a browser.\n',
      )
    }
    process.exitCode = 1
    return
  }

  process.stdout.write(
    `✓ health ok: service=${result.payload.service} version=${result.payload.version} commit=${result.payload.commit}\n`,
  )
  process.stdout.write(
    '  Smoke verified liveness/build only. Verify sign-in, gallery, upload, and download flows in a browser.\n',
  )
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  await main()
}
