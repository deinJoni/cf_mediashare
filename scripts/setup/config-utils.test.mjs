import assert from 'node:assert/strict'
import test from 'node:test'
import {
  foreignConfigProblems,
  overlayDriftProblems,
  parseJsonc,
  r2BucketListIncludes,
  readConfig,
  replaceConfigStringField,
  syncOverlayConfig,
  templateConfigPath,
  templatePersonalizationProblems,
  validateStaticConfig,
} from './config-utils.mjs'

const DATABASE_ID = '123e4567-e89b-42d3-a456-426614174000'
const ACCOUNT_ID = '0123456789abcdef0123456789abcdef'
const ACCESS_AUD = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

function provisionedConfig() {
  const { raw } = readConfig(templateConfigPath)
  let next = replaceConfigStringField(raw, 'database_id', DATABASE_ID, 'test')
  next = replaceConfigStringField(next, 'CF_ACCOUNT_ID', ACCOUNT_ID, 'test')
  next = replaceConfigStringField(next, 'ACCESS_TEAM_DOMAIN', 'team.cloudflareaccess.com', 'test')
  next = replaceConfigStringField(next, 'ACCESS_AUD', ACCESS_AUD, 'test')
  return parseJsonc(next, 'test config')
}

test('parseJsonc accepts comments and trailing commas', () => {
  const parsed = parseJsonc(
    `{
      // comment
      "a": "https://example.com", // inline
      "b": [1, 2,],
    }`,
    'fixture',
  )
  assert.deepEqual(parsed, { a: 'https://example.com', b: [1, 2] })
})

test('committed wrangler template is structurally valid and depersonalized', () => {
  const { config } = readConfig(templateConfigPath)
  assert.deepEqual(templatePersonalizationProblems(config), [])
  const check = validateStaticConfig(config, { requireAccess: false, requireProvisioned: false })
  assert.deepEqual(check.errors, [])
})

test('template placeholders fail pre-deploy validation until setup fills them', () => {
  const { config } = readConfig(templateConfigPath)
  const check = validateStaticConfig(config, { requireAccess: false, requireProvisioned: true })
  assert.ok(
    check.errors.some((error) => error.includes('database_id is still the template placeholder')),
  )
  assert.ok(check.errors.some((error) => error.includes('CF_ACCOUNT_ID is blank')))
})

test('a provisioned config with Access values passes static validation', () => {
  const check = validateStaticConfig(provisionedConfig(), {
    requireAccess: true,
    requireProvisioned: true,
  })
  assert.deepEqual(check.errors, [])
})

test('MAX_UPLOAD_BYTES is required and must be a positive safe integer string', () => {
  const missing = provisionedConfig()
  delete missing.vars.MAX_UPLOAD_BYTES
  const missingCheck = validateStaticConfig(missing, {
    requireAccess: true,
    requireProvisioned: true,
  })
  assert.ok(missingCheck.errors.some((error) => error.includes('MAX_UPLOAD_BYTES is missing')))

  for (const invalid of [
    '',
    'abc',
    '0',
    '-1',
    '1.5',
    '1e3',
    'Infinity',
    String(Number.MAX_SAFE_INTEGER + 1),
  ]) {
    const config = provisionedConfig()
    config.vars.MAX_UPLOAD_BYTES = invalid
    const check = validateStaticConfig(config, { requireAccess: true, requireProvisioned: true })
    assert.ok(
      check.errors.some((error) =>
        error.includes('MAX_UPLOAD_BYTES must be a positive safe integer'),
      ),
      `expected ${JSON.stringify(invalid)} to fail validation`,
    )
  }

  const valid = provisionedConfig()
  valid.vars.MAX_UPLOAD_BYTES = '1024'
  assert.deepEqual(
    validateStaticConfig(valid, { requireAccess: true, requireProvisioned: true }).errors,
    [],
  )
})

test('MAX_UPLOAD_BYTES must be configured as a string, not a JSON number', () => {
  const config = provisionedConfig()
  config.vars.MAX_UPLOAD_BYTES = 1024
  const check = validateStaticConfig(config, { requireAccess: true, requireProvisioned: true })
  assert.ok(check.errors.some((error) => error.includes('MAX_UPLOAD_BYTES must be a string')))
})

test('R2 binding and vars bucket names must match', () => {
  const config = provisionedConfig()
  config.vars.R2_BUCKET_NAME = 'different-bucket'
  const check = validateStaticConfig(config, { requireAccess: true, requireProvisioned: true })
  assert.ok(check.errors.some((error) => error.includes('R2 bucket mismatch')))
})

test('personalized template values are detected', () => {
  const config = provisionedConfig()
  const problems = templatePersonalizationProblems(config)
  assert.ok(problems.some((problem) => problem.includes('database_id')))
  assert.ok(problems.some((problem) => problem.includes('CF_ACCOUNT_ID')))
  assert.ok(problems.some((problem) => problem.includes('ACCESS_TEAM_DOMAIN')))
  assert.ok(problems.some((problem) => problem.includes('ACCESS_AUD')))
})

test('replacing config string fields preserves JSONC comments', () => {
  const { raw } = readConfig(templateConfigPath)
  const next = replaceConfigStringField(raw, 'database_id', DATABASE_ID, 'test')
  assert.ok(next.includes('// Metadata DB'))
  assert.ok(next.includes(`"database_id": "${DATABASE_ID}"`))
})

test('matching account and database ids are not treated as foreign', () => {
  const { values } = validateStaticConfig(provisionedConfig(), {
    requireAccess: true,
    requireProvisioned: true,
  })
  const problems = foreignConfigProblems(values, ACCOUNT_ID, [
    { name: 'cf-mediashare-db', uuid: DATABASE_ID },
  ])
  assert.deepEqual(problems, [])
})

test('foreign account and database ids are detected before provisioning', () => {
  const { values } = validateStaticConfig(provisionedConfig(), {
    requireAccess: true,
    requireProvisioned: true,
  })
  const problems = foreignConfigProblems(values, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', [])
  assert.ok(problems.some((problem) => problem.includes('CF_ACCOUNT_ID')))
  assert.ok(problems.some((problem) => problem.includes('no database with that id exists')))
})

test('a same-name database with a different id is detected as ambiguous', () => {
  const { values } = validateStaticConfig(provisionedConfig(), {
    requireAccess: true,
    requireProvisioned: true,
  })
  const problems = foreignConfigProblems(values, ACCOUNT_ID, [
    { name: 'cf-mediashare-db', uuid: '999e4567-e89b-42d3-a456-426614174000' },
  ])
  assert.ok(problems.some((problem) => problem.includes('does not match configured database_id')))
})

test('R2 bucket list parsing matches exact bucket names only', () => {
  const output =
    'name:  cf-mediashare-media\ncreation_date:  2026-01-01\n\nname:  other\ncreation_date:  2026-01-01'
  assert.equal(r2BucketListIncludes(output, 'cf-mediashare-media'), true)
  assert.equal(r2BucketListIncludes(output, 'cf-mediashare'), false)
  assert.equal(r2BucketListIncludes(output, 'media'), false)
})

test('Access app/policy pins are independently optional', () => {
  const config = provisionedConfig()
  config.vars.ACCESS_APP_ID = '123e4567-e89b-42d3-a456-426614174001'
  const check = validateStaticConfig(config, { requireAccess: true, requireProvisioned: true })
  assert.deepEqual(check.errors, [])
})

test('dev-stub vars in wrangler.jsonc fail validation — they must never deploy', () => {
  for (const key of ['DEV_STUB_ACCESS', 'DEV_STUB_EMAIL', 'dev_stub_anything']) {
    const config = provisionedConfig()
    config.vars[key] = 'true'
    const check = validateStaticConfig(config, { requireAccess: true, requireProvisioned: true })
    assert.ok(
      check.errors.some((error) => error.includes(`vars.${key}`)),
      `expected an error for ${key}`,
    )
  }
})

test('a provisioned config without dev-stub vars passes the stub check', () => {
  const config = provisionedConfig()
  const check = validateStaticConfig(config, { requireAccess: true, requireProvisioned: true })
  assert.deepEqual(check.errors, [])
})

/** Build the JSONC text of a drifted overlay: an older-generation config missing
 * triggers, the /mcp route, and the MCP vars — plus operator values filled in. */
function driftedOverlayRaw() {
  const { raw } = readConfig(templateConfigPath)
  let next = raw
  next = next.replace(/"triggers":\s*\{[^}]*\},\n/, '')
  next = next.replace('["/api/*", "/mcp"]', '["/api/*"]')
  next = next.replace(/\n\s*"MCP_ENABLED": "false",/, '')
  next = next.replace(/\n\s*"MCP_MAX_RESOURCE_BYTES": "8388608",/, '')
  next = replaceConfigStringField(next, 'database_id', DATABASE_ID, 'test')
  next = replaceConfigStringField(next, 'CF_ACCOUNT_ID', ACCOUNT_ID, 'test')
  next = replaceConfigStringField(next, 'ACCESS_TEAM_DOMAIN', 'team.cloudflareaccess.com', 'test')
  next = replaceConfigStringField(next, 'ACCESS_AUD', ACCESS_AUD, 'test')
  return next
}

test('syncOverlayConfig carries operator values into the current template structure', () => {
  const { raw: templateRaw } = readConfig(templateConfigPath)
  const result = syncOverlayConfig(templateRaw, driftedOverlayRaw(), { overlayLabel: 'test' })
  assert.deepEqual(result.errors, [])

  const synced = parseJsonc(result.raw, 'synced')
  assert.equal(synced.d1_databases[0].database_id, DATABASE_ID)
  assert.equal(synced.vars.CF_ACCOUNT_ID, ACCOUNT_ID)
  assert.equal(synced.vars.ACCESS_TEAM_DOMAIN, 'team.cloudflareaccess.com')
  assert.equal(synced.vars.ACCESS_AUD, ACCESS_AUD)

  // structural gains from the template
  assert.deepEqual(synced.triggers.crons, ['17 3 * * *'])
  assert.deepEqual(synced.assets.run_worker_first, ['/api/*', '/mcp'])
  assert.equal(synced.vars.MCP_ENABLED, 'false')
  assert.equal(synced.vars.MCP_MAX_RESOURCE_BYTES, '8388608')

  // template comments survive the merge
  assert.ok(result.raw.includes('// Committed template'))
  assert.ok(result.preserved.some((entry) => entry.includes('database_id')))
})

test('syncOverlayConfig drops overlay vars the template no longer knows', () => {
  const { raw: templateRaw } = readConfig(templateConfigPath)
  let overlayRaw = driftedOverlayRaw()
  overlayRaw = overlayRaw.replace(
    '"ACCESS_TEAM_DOMAIN": "team.cloudflareaccess.com",',
    '"ACCESS_TEAM_DOMAIN": "team.cloudflareaccess.com",\n    "ALLOWED_MIME_PREFIXES": "image/,video/",',
  )
  const result = syncOverlayConfig(templateRaw, overlayRaw, { overlayLabel: 'test' })
  assert.deepEqual(result.errors, [])
  assert.deepEqual(result.dropped, ['ALLOWED_MIME_PREFIXES'])
  assert.ok(!result.raw.includes('ALLOWED_MIME_PREFIXES'))
})

test('syncOverlayConfig preserves deliberate customizations', () => {
  const { raw: templateRaw } = readConfig(templateConfigPath)
  let overlayRaw = driftedOverlayRaw()
  overlayRaw = replaceConfigStringField(overlayRaw, 'MAX_UPLOAD_BYTES', '1073741824', 'test')
  overlayRaw = replaceConfigStringField(overlayRaw, 'name', 'my-photos', 'test')
  overlayRaw = replaceConfigStringField(overlayRaw, 'bucket_name', 'my-photos-media', 'test')
  overlayRaw = replaceConfigStringField(overlayRaw, 'R2_BUCKET_NAME', 'my-photos-media', 'test')
  const result = syncOverlayConfig(templateRaw, overlayRaw, { overlayLabel: 'test' })
  assert.deepEqual(result.errors, [])
  const synced = parseJsonc(result.raw, 'synced')
  assert.equal(synced.vars.MAX_UPLOAD_BYTES, '1073741824')
  assert.equal(synced.name, 'my-photos')
  assert.equal(synced.r2_buckets[0].bucket_name, 'my-photos-media')
  assert.equal(synced.vars.R2_BUCKET_NAME, 'my-photos-media')
})

test('syncOverlayConfig is a no-op for a fresh template copy', () => {
  const { raw: templateRaw } = readConfig(templateConfigPath)
  const result = syncOverlayConfig(templateRaw, templateRaw, { overlayLabel: 'test' })
  assert.deepEqual(result.errors, [])
  assert.deepEqual(result.preserved, [])
  assert.deepEqual(result.dropped, [])
  assert.equal(result.changed, false)
})

test('syncOverlayConfig refuses non-string overlay vars instead of guessing', () => {
  const { raw: templateRaw } = readConfig(templateConfigPath)
  let overlayRaw = driftedOverlayRaw()
  overlayRaw = overlayRaw.replace(
    '"MAX_UPLOAD_BYTES": "5368709120"',
    '"MAX_UPLOAD_BYTES": 5368709120',
  )
  const result = syncOverlayConfig(templateRaw, overlayRaw, { overlayLabel: 'test' })
  assert.ok(result.errors.some((error) => error.includes('vars.MAX_UPLOAD_BYTES')))
})

test('a synced legacy overlay passes full static validation', () => {
  const { raw: templateRaw } = readConfig(templateConfigPath)
  const result = syncOverlayConfig(templateRaw, driftedOverlayRaw(), { overlayLabel: 'test' })
  const synced = parseJsonc(result.raw, 'synced')
  const check = validateStaticConfig(synced, { requireAccess: true, requireProvisioned: true })
  assert.deepEqual(check.errors, [])
})

test('overlayDriftProblems flags missing crons, routes, and vars', () => {
  const { config: templateConfig } = readConfig(templateConfigPath)
  const drifted = parseJsonc(driftedOverlayRaw(), 'drifted')
  const problems = overlayDriftProblems(templateConfig, drifted)
  assert.ok(problems.some((problem) => problem.includes('triggers.crons')))
  assert.ok(problems.some((problem) => problem.includes('run_worker_first')))
  assert.ok(problems.some((problem) => problem.includes('MCP_ENABLED')))
})

test('overlayDriftProblems is silent when the overlay matches the template', () => {
  const { config: templateConfig, raw } = readConfig(templateConfigPath)
  const overlay = parseJsonc(raw, 'overlay')
  assert.deepEqual(overlayDriftProblems(templateConfig, overlay), [])
})

test('MCP_ENABLED=true without the /mcp worker-first route fails validation', () => {
  const config = provisionedConfig()
  config.vars.MCP_ENABLED = 'true'
  config.assets.run_worker_first = ['/api/*']
  const check = validateStaticConfig(config, { requireAccess: true, requireProvisioned: true })
  assert.ok(check.errors.some((error) => error.includes('MCP_ENABLED')))
})

test('MCP_ENABLED=true with the /mcp worker-first route passes validation', () => {
  const config = provisionedConfig()
  config.vars.MCP_ENABLED = 'true'
  config.assets.run_worker_first = ['/api/*', '/mcp']
  const check = validateStaticConfig(config, { requireAccess: true, requireProvisioned: true })
  assert.deepEqual(check.errors, [])
})

test('sync preserves a customized reconcile cron cadence', () => {
  const { raw: templateRaw } = readConfig(templateConfigPath)
  let overlayRaw = driftedOverlayRaw()
  // driftedOverlayRaw strips triggers; re-add an operator-customized cadence
  overlayRaw = overlayRaw.replace(
    '"observability": {',
    '"triggers": {\n    "crons": ["0 1 * * 0"],\n  },\n  "observability": {',
  )
  const result = syncOverlayConfig(templateRaw, overlayRaw, { overlayLabel: 'test' })
  assert.deepEqual(result.errors, [])
  const synced = parseJsonc(result.raw, 'synced')
  assert.deepEqual(synced.triggers.crons, ['0 1 * * 0'])
  assert.ok(result.preserved.some((entry) => entry.includes('triggers')))
})

test('sync injects an uncommented limits block the template only hints at', () => {
  const { raw: templateRaw } = readConfig(templateConfigPath)
  let overlayRaw = driftedOverlayRaw()
  overlayRaw = overlayRaw.replace(
    '"observability": {',
    '"limits": { "cpu_ms": 300000 },\n  "observability": {',
  )
  const result = syncOverlayConfig(templateRaw, overlayRaw, { overlayLabel: 'test' })
  assert.deepEqual(result.errors, [])
  const synced = parseJsonc(result.raw, 'synced')
  assert.equal(synced.limits.cpu_ms, 300000)
})

test('sync preserves custom-domain routing keys and drops unknown fork keys loudly', () => {
  const { raw: templateRaw } = readConfig(templateConfigPath)
  let overlayRaw = driftedOverlayRaw()
  overlayRaw = overlayRaw.replace(
    '"observability": {',
    '"workers_dev": false,\n  "routes": ["photos.example.com/*"],\n  "my_fork_feature": { "x": 1 },\n  "observability": {',
  )
  const result = syncOverlayConfig(templateRaw, overlayRaw, { overlayLabel: 'test' })
  assert.deepEqual(result.errors, [])
  const synced = parseJsonc(result.raw, 'synced')
  assert.equal(synced.workers_dev, false)
  assert.deepEqual(synced.routes, ['photos.example.com/*'])
  assert.equal(synced.my_fork_feature, undefined)
  assert.deepEqual(result.droppedStructural, ['my_fork_feature'])
})

test('sync does not churn when operator structure matches the template', () => {
  const { raw: templateRaw } = readConfig(templateConfigPath)
  // fresh-copy overlay: template structure verbatim — no structural preservation noise
  const result = syncOverlayConfig(templateRaw, templateRaw, { overlayLabel: 'test' })
  assert.equal(result.preserved.length, 0)
  assert.deepEqual(result.droppedStructural, [])
})

test('a customized cron cadence is not flagged as drift', () => {
  const { config: templateConfig } = readConfig(templateConfigPath)
  const drifted = parseJsonc(driftedOverlayRaw(), 'drifted')
  drifted.triggers = { crons: ['0 1 * * 0'] }
  const problems = overlayDriftProblems(templateConfig, drifted)
  assert.ok(!problems.some((problem) => problem.includes('triggers.crons')))
})

test('completely missing crons are still flagged as drift', () => {
  const { config: templateConfig } = readConfig(templateConfigPath)
  const drifted = parseJsonc(driftedOverlayRaw(), 'drifted')
  const problems = overlayDriftProblems(templateConfig, drifted)
  assert.ok(problems.some((problem) => problem.includes('triggers.crons')))
})

test('secret keys in vars are rejected as plaintext deployment hazards', () => {
  for (const key of ['CLOUDFLARE_API_TOKEN', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY']) {
    const config = provisionedConfig()
    config.vars[key] = 'shhh'
    const check = validateStaticConfig(config, { requireAccess: true, requireProvisioned: true })
    assert.ok(
      check.errors.some((error) => error.includes(`vars.${key}`) && error.includes('secret')),
      `expected a secret error for ${key}`,
    )
  }
})

test('secret-like names in nested env vars warn without blocking', () => {
  const config = provisionedConfig()
  config.env = { production: { vars: { CUSTOM_API_SECRET: 'x' } } }
  const check = validateStaticConfig(config, { requireAccess: true, requireProvisioned: true })
  assert.deepEqual(check.errors, [])
  assert.ok(check.warnings.some((warning) => warning.includes('CUSTOM_API_SECRET')))
})

test('dev-stub vars in nested env blocks are rejected too', () => {
  const config = provisionedConfig()
  config.env = { production: { vars: { DEV_STUB_ACCESS: 'true' } } }
  const check = validateStaticConfig(config, { requireAccess: true, requireProvisioned: true })
  assert.ok(check.errors.some((error) => error.includes('env.production.vars.DEV_STUB_ACCESS')))
})

test('missing /api/* worker-first routing is a hard validation error', () => {
  const config = provisionedConfig()
  config.assets.run_worker_first = ['/mcp']
  const check = validateStaticConfig(config, { requireAccess: true, requireProvisioned: true })
  assert.ok(check.errors.some((error) => error.includes('/api/*')))
})

test('run_worker_first object form is understood', () => {
  const config = provisionedConfig()
  config.assets.run_worker_first = { include: ['/api/*', '/mcp'] }
  const check = validateStaticConfig(config, { requireAccess: true, requireProvisioned: true })
  assert.deepEqual(check.errors, [])
})

test('MCP_ENABLED must be exactly true or false', () => {
  const config = provisionedConfig()
  config.vars.MCP_ENABLED = 'yes'
  const check = validateStaticConfig(config, { requireAccess: true, requireProvisioned: true })
  assert.ok(check.errors.some((error) => error.includes('MCP_ENABLED must be exactly')))
})

test('MCP_MAX_RESOURCE_BYTES must be a positive integer string when set', () => {
  const config = provisionedConfig()
  config.vars.MCP_MAX_RESOURCE_BYTES = 'lots'
  const check = validateStaticConfig(config, { requireAccess: true, requireProvisioned: true })
  assert.ok(check.errors.some((error) => error.includes('MCP_MAX_RESOURCE_BYTES')))
})

test('a conflicting top-level account_id is rejected', () => {
  const config = provisionedConfig()
  config.account_id = 'ffffffffffffffffffffffffffffffff'
  const check = validateStaticConfig(config, { requireAccess: true, requireProvisioned: true })
  assert.ok(check.errors.some((error) => error.includes('account_id')))
})

test('a matching top-level account_id is tolerated', () => {
  const config = provisionedConfig()
  config.account_id = ACCOUNT_ID
  const check = validateStaticConfig(config, { requireAccess: true, requireProvisioned: true })
  assert.deepEqual(check.errors, [])
})
