#!/usr/bin/env node
/**
 * One-shot provisioning for a fresh Cloudflare account.
 *
 * Creates the R2 bucket and D1 database, writes the D1 id + account id into the
 * gitignored wrangler.jsonc overlay, applies migrations, and sets the bucket
 * CORS rules needed for direct-to-R2 browser uploads. Idempotent: re-running
 * skips what exists, but refuses values that belong to another account.
 *
 *   pnpm run setup                          # provision + migrate (remote)
 *   pnpm run setup --local                  # also migrate the local dev D1
 *   pnpm run setup --origin https://x.dev   # restrict upload CORS to your app origin
 *
 * Requires: `wrangler login` (or CLOUDFLARE_API_TOKEN) beforehand.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  databaseIdOf,
  ensureLocalConfig,
  extractConfigValues,
  foreignConfigProblems,
  isBlank,
  isPlaceholderDatabaseId,
  localConfigPath,
  r2BucketListIncludes,
  readConfig,
  replaceConfigStringField,
  validateStaticConfig,
  wrangler,
  writeConfig,
} from './config-utils.mjs'

const argv = process.argv.slice(2)
const withLocal = argv.includes('--local')
const originFlag = argv.indexOf('--origin')
const knownFlags = ['--local', '--origin']
{
  const unknown = argv.filter(
    (arg, index) =>
      arg.startsWith('-') &&
      !knownFlags.includes(arg) &&
      !(originFlag !== -1 && index === originFlag + 1),
  )
  // the --origin value is positional relative to its flag, so it is not itself a flag
  if (unknown.length > 0) {
    die(
      `Unknown argument(s): ${unknown.join(', ')}.`,
      'Usage: pnpm run setup [--local] [--origin https://photos.example.com]',
    )
  }
}
const corsOrigin = originFlag !== -1 ? argv[originFlag + 1] : null
if (originFlag !== -1 && (!corsOrigin || corsOrigin.startsWith('--'))) {
  die('Pass an origin value after --origin, for example `--origin https://photos.example.com`.')
}
if (corsOrigin !== null && corsOrigin !== '*') {
  let parsed
  try {
    parsed = new URL(corsOrigin)
  } catch {
    die(`--origin must be a valid http(s) origin or "*"; got "${corsOrigin}".`)
  }
  if (
    !['https:', 'http:'].includes(parsed.protocol) ||
    parsed.pathname !== '/' ||
    parsed.search ||
    parsed.hash ||
    parsed.username ||
    parsed.password
  ) {
    die(
      `--origin must be a bare http(s) origin without path, query, or credentials; got "${corsOrigin}".`,
      'Example: --origin https://photos.example.com',
    )
  }
}

function log(msg) {
  process.stdout.write(`\n› ${msg}\n`)
}

function die(msg, detail) {
  process.stderr.write(`\n✗ ${msg}\n${detail ? detail + '\n' : ''}`)
  process.exit(1)
}

// --- Authentication / account selection ------------------------------------
function whoami() {
  const res = wrangler(['whoami', '--json'], { configPath: null })
  try {
    return JSON.parse(res.stdout.trim())
  } catch {
    return null
  }
}

function requireAccountId() {
  if (process.env.CF_ACCOUNT_ID) {
    die(
      'The deprecated CF_ACCOUNT_ID environment variable is set. Wrangler still honors it as a hidden account-selection input, which can steer provisioning independently of setup validation.',
      'Unset it and export CLOUDFLARE_ACCOUNT_ID instead, then re-run `pnpm run setup`.',
    )
  }
  const rawEnvAccountId = process.env.CLOUDFLARE_ACCOUNT_ID
  if (rawEnvAccountId && !/^[0-9a-f]{32}$/i.test(rawEnvAccountId)) {
    die(
      `CLOUDFLARE_ACCOUNT_ID is set to "${rawEnvAccountId}", which is not a 32-character hexadecimal account id.`,
      'Fix or unset CLOUDFLARE_ACCOUNT_ID, then re-run `pnpm run setup`.',
    )
  }
  const envAccountId = rawEnvAccountId || undefined
  const identity = whoami()
  if (!identity?.loggedIn) {
    die(
      'Wrangler is not authenticated, so setup cannot determine which Cloudflare account to provision.',
      'Run `pnpm exec wrangler login`, or export CLOUDFLARE_API_TOKEN (and CLOUDFLARE_ACCOUNT_ID when the token can access multiple accounts).',
    )
  }

  const accounts = Array.isArray(identity.accounts) ? identity.accounts : []
  if (envAccountId) {
    if (accounts.length > 0 && !accounts.some((account) => account.id === envAccountId)) {
      die(
        `CLOUDFLARE_ACCOUNT_ID (${envAccountId}) is not one of the accounts available to these credentials.`,
        `Available accounts: ${accounts.map((account) => `${account.name} (${account.id})`).join(', ') || '(none listed)'}`,
      )
    }
    return envAccountId
  }

  if (accounts.length === 1) {
    const accountId = accounts[0].id
    if (/^[0-9a-f]{32}$/i.test(accountId ?? '')) return accountId
    die(
      'Wrangler authenticated, but setup could not parse a valid account id from `wrangler whoami --json`.',
      'Export CLOUDFLARE_ACCOUNT_ID explicitly, then re-run `pnpm run setup`.',
    )
  }
  if (accounts.length === 0) {
    die(
      'The authenticated credentials do not list any Cloudflare accounts.',
      'Export CLOUDFLARE_ACCOUNT_ID for the account you want to provision, then re-run `pnpm run setup`.',
    )
  }

  die(
    'These credentials can access multiple Cloudflare accounts; setup will not guess which one to use.',
    `Export CLOUDFLARE_ACCOUNT_ID first. Available accounts: ${accounts
      .map((account) => `${account.name} (${account.id})`)
      .join(', ')}`,
  )
}

// --- Remote state ------------------------------------------------------------
function listD1Databases() {
  const res = wrangler(['d1', 'list', '--json'], { configPath: null })
  if (!res.ok) {
    die(
      'Could not list D1 databases, so setup cannot safely validate whether wrangler.jsonc belongs to this account.',
      res.stderr.trim() || res.stdout.trim(),
    )
  }
  try {
    const databases = JSON.parse(res.stdout)
    if (!Array.isArray(databases)) throw new Error('expected a JSON array')
    return databases
  } catch {
    die('Could not parse `wrangler d1 list --json` output.', res.stdout)
  }
}

function ensureBucket(bucketName) {
  log(`Ensuring R2 bucket "${bucketName}"`)
  const list = wrangler(['r2', 'bucket', 'list'], { configPath: null })
  if (list.ok && r2BucketListIncludes(list.stdout, bucketName)) {
    process.stdout.write('  already exists — skipping\n')
    return
  }
  const create = wrangler(['r2', 'bucket', 'create', bucketName], { configPath: null })
  if (!create.ok) {
    if (/already (exists|owned)/i.test(create.stderr)) {
      process.stdout.write('  already exists — skipping\n')
      return
    }
    die(`Failed to create R2 bucket "${bucketName}"`, create.stderr)
  }
  process.stdout.write('  created\n')
}

// --- R2 CORS ----------------------------------------------------------------
// Direct-to-R2 uploads are presigned PUTs from the browser, so the bucket must
// answer CORS preflights. This is not a data-exposure surface: the bucket stays
// private and only signed URLs grant access — CORS merely lets the browser send
// the PUT. Pass --origin to pin it to your app origin instead of "*".
function existingCorsRules(bucketName) {
  const res = wrangler(['r2', 'bucket', 'cors', 'list', bucketName], { configPath: null })
  if (!res.ok) return null
  return res.stdout.includes('allowed_origins') ? res.stdout : ''
}

function setBucketCors(bucketName) {
  if (corsOrigin === null) {
    // No explicit --origin: never clobber existing rules — an operator who
    // pinned an origin earlier must not have it silently widened back to "*".
    const existing = existingCorsRules(bucketName)
    if (existing === null) {
      process.stdout.write(
        '  ⚠ could not read existing CORS rules; leaving them untouched. ' +
          'Pass --origin explicitly to set them.\n',
      )
      return
    }
    if (existing !== '') {
      process.stdout.write(
        '  CORS rules already exist — preserving them (pass --origin explicitly to overwrite)\n',
      )
      return
    }
  }
  const origin = corsOrigin ?? '*'
  log(`Setting CORS rules on "${bucketName}" (origin: ${origin})`)
  const rules = {
    rules: [
      {
        allowed: {
          origins: [origin],
          methods: ['GET', 'PUT', 'HEAD'],
          headers: ['*'],
        },
        exposeHeaders: ['ETag'],
        maxAgeSeconds: 3600,
      },
    ],
  }
  const tmp = mkdtempSync(join(tmpdir(), 'cf-mediashare-'))
  const file = join(tmp, 'cors.json')
  writeFileSync(file, JSON.stringify(rules, null, 2))
  try {
    const res = wrangler(['r2', 'bucket', 'cors', 'set', bucketName, '--file', file, '--force'], {
      configPath: null,
    })
    if (!res.ok) {
      // Non-fatal: uploads still work via the Worker proxy fallback without CORS.
      process.stdout.write(
        `  ⚠ could not set CORS (${res.stderr.trim().split('\n')[0]}). Uploads still work through the Worker ` +
          'proxy fallback for now, but once R2 upload secrets are configured the browser PUTs directly to R2 ' +
          'and missing CORS becomes an upload outage. Set the rules before configuring those secrets:\n' +
          `    pnpm exec wrangler r2 bucket cors set ${bucketName} --file <rules.json>\n`,
      )
      return
    }
    process.stdout.write('  done\n')
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

function ensureD1(databaseName, databases) {
  log(`Ensuring D1 database "${databaseName}"`)
  const existing = databases.find((database) => database.name === databaseName)
  const existingId = existing ? databaseIdOf(existing) : null
  if (existingId) {
    process.stdout.write(`  already exists (${existingId}) — skipping\n`)
    return existingId
  }

  const create = wrangler(['d1', 'create', databaseName], { configPath: null })
  if (!create.ok) die(`Failed to create D1 database "${databaseName}"`, create.stderr)
  const id = (create.stdout.match(
    /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i,
  ) || [])[0]
  if (!id) die('Created D1 but could not parse its database_id from output', create.stdout)
  process.stdout.write(`  created (${id})\n`)
  return id
}

// --- Validation --------------------------------------------------------------
function dieIfForeignConfig(problems) {
  if (problems.length === 0) return
  die(
    'wrangler.jsonc contains identifiers that do not belong to the active Cloudflare account; refusing to provision or overwrite them.',
    [
      ...problems.map((problem) => `  - ${problem}`),
      '',
      'This usually means the local overlay was copied from another deployment. To provision this account cleanly, preserve the old overlay and start from the template:',
      '  mv wrangler.jsonc wrangler.jsonc.backup',
      '  cp wrangler.template.jsonc wrangler.jsonc',
      '  pnpm run setup',
      "If you meant to use the original deployment instead, authenticate wrangler to that deployment's Cloudflare account.",
    ].join('\n'),
  )
}

function validateLocalShape(config) {
  const check = validateStaticConfig(config, {
    requireAccess: false,
    requireProvisioned: false,
  })
  if (check.errors.length > 0) {
    die(
      'wrangler.jsonc is internally inconsistent; fix it before provisioning.',
      check.errors.map((error) => `  - ${error}`).join('\n'),
    )
  }
  return check.values
}

// --- Patch wrangler.jsonc ----------------------------------------------------
function writeProvisionedValues(databaseId, accountId) {
  const { raw, config } = readConfig(localConfigPath)
  const values = extractConfigValues(config)
  let next = raw
  const wrote = []

  if (values.databaseId !== databaseId) {
    if (!isPlaceholderDatabaseId(values.databaseId)) {
      die(
        `Refusing to replace existing database_id ${values.databaseId} with ${databaseId}.`,
        'Resolve the foreign/ambiguous database configuration shown above before re-running setup.',
      )
    }
    next = replaceConfigStringField(next, 'database_id', databaseId, localConfigPath)
    wrote.push('database_id')
  }

  if (values.accountId !== accountId) {
    if (!isBlank(values.accountId)) {
      die(
        `Refusing to replace existing CF_ACCOUNT_ID ${values.accountId} with ${accountId}.`,
        'Resolve the foreign account configuration shown above before re-running setup.',
      )
    }
    next = replaceConfigStringField(next, 'CF_ACCOUNT_ID', accountId, localConfigPath)
    wrote.push('CF_ACCOUNT_ID')
  }

  writeConfig(localConfigPath, next)
  process.stdout.write(
    wrote.length > 0
      ? `  wrote ${wrote.join(' + ')} into wrangler.jsonc\n`
      : '  wrangler.jsonc already has the provisioned ids\n',
  )
}

function validateProvisionedConfig() {
  const { config } = readConfig(localConfigPath)
  const check = validateStaticConfig(config, {
    requireAccess: false,
    requireProvisioned: true,
  })
  if (check.errors.length > 0) {
    die(
      'Provisioning finished, but the resulting wrangler.jsonc failed validation.',
      check.errors.map((error) => `  - ${error}`).join('\n'),
    )
  }
}

// --- Migrations --------------------------------------------------------------
function applyMigrations(databaseName) {
  log('Applying D1 migrations (remote)')
  const remote = wrangler(['d1', 'migrations', 'apply', databaseName, '--remote'], {
    capture: false,
  })
  if (!remote.ok) die('Remote migrations failed')

  if (withLocal) {
    log('Applying D1 migrations (local)')
    const local = wrangler(['d1', 'migrations', 'apply', databaseName, '--local'], {
      capture: false,
    })
    if (!local.ok) die('Local migrations failed')
  }
}

// --- Run ----------------------------------------------------------------------
log('cf-mediashare provisioning')
try {
  ensureLocalConfig()
} catch (error) {
  die(error instanceof Error ? error.message : String(error))
}

let initial
try {
  initial = readConfig(localConfigPath)
} catch (error) {
  die(error instanceof Error ? error.message : String(error))
}
const values = validateLocalShape(initial.config)
const accountId = requireAccountId()
const databases = listD1Databases()
dieIfForeignConfig(foreignConfigProblems(values, accountId, databases))

ensureBucket(values.bucketName)
setBucketCors(values.bucketName)
const databaseId = ensureD1(values.databaseName, databases)
writeProvisionedValues(databaseId, accountId)
validateProvisionedConfig()
applyMigrations(values.databaseName)

log('Done.')
process.stdout.write(
  [
    'Next steps:',
    '  1. Run the first pre-Access deploy to establish the workers.dev URL:',
    '       pnpm run deploy:bootstrap',
    '  2. Configure Cloudflare Access in the Zero Trust dashboard (see DEPLOY.md), then set',
    '     ACCESS_TEAM_DOMAIN + ACCESS_AUD in the gitignored wrangler.jsonc overlay.',
    '  3. Create an R2 API token (Object Read & Write, scoped to this bucket) so uploads go',
    '     directly to R2 instead of through the Worker:',
    '       pnpm exec wrangler secret put R2_ACCESS_KEY_ID',
    '       pnpm exec wrangler secret put R2_SECRET_ACCESS_KEY',
    '     (Optional — without them, uploads proxy through the Worker.)',
    `  4. Seed groups + members: copy scripts/setup/seed.example.sql → seed.sql, edit, then`,
    `     wrangler d1 execute ${values.databaseName} --remote --file scripts/setup/seed.sql`,
    '  5. pnpm run deploy',
    '',
  ].join('\n'),
)
