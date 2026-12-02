import assert from 'node:assert/strict'
import test from 'node:test'
import {
  foreignConfigProblems,
  parseJsonc,
  r2BucketListIncludes,
  readConfig,
  replaceConfigStringField,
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
