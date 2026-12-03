#!/usr/bin/env node
/**
 * Pre-deploy validation for the generated wrangler.jsonc overlay.
 *
 * Static checks always run. Best-effort remote checks verify that the account,
 * D1 database, R2 bucket, and Access app belong to the authenticated Cloudflare
 * account/team; when a remote API lacks sufficient permissions, validation says
 * so instead of silently passing.
 *
 *   node scripts/setup/validate-config.mjs
 *   node scripts/setup/validate-config.mjs --allow-incomplete-access  # bootstrap deploy
 *   node scripts/setup/validate-config.mjs --offline                  # static checks only
 */
import { existsSync } from 'node:fs'
import {
  databaseIdOf,
  isBlank,
  localConfigPath,
  normalizeTeamDomain,
  overlayDriftProblems,
  r2BucketListIncludes,
  readConfig,
  templateConfigPath,
  validateStaticConfig,
  wrangler,
} from './config-utils.mjs'

const argv = process.argv.slice(2)
const allowIncompleteAccess = argv.includes('--allow-incomplete-access')
const offline = argv.includes('--offline')
const showHelp = argv.includes('--help') || argv.includes('-h')
const knownArgs = ['--allow-incomplete-access', '--offline', '--help', '-h']
const unknownArgs = argv.filter((arg) => !knownArgs.includes(arg))
if (!showHelp && unknownArgs.length > 0) {
  process.stderr.write(`Unknown argument(s): ${unknownArgs.join(', ')} — try --help\n`)
  process.exit(2)
}

if (showHelp) {
  process.stdout.write(
    [
      'Validate the generated wrangler.jsonc before deploying.',
      '',
      'Options:',
      '  --allow-incomplete-access  Permit blank Access vars for the initial bootstrap deploy',
      '  --offline                  Skip authenticated Cloudflare checks',
      '',
    ].join('\n'),
  )
  process.exit(0)
}

function fail(errors, warnings) {
  if (warnings.length > 0) {
    process.stdout.write(
      `\nConfig validation warnings:\n${warnings.map((w) => `  ⚠ ${w}`).join('\n')}\n`,
    )
  }
  if (errors.length > 0) {
    process.stderr.write(
      `\n✗ Config validation failed:\n${errors.map((e) => `  - ${e}`).join('\n')}\n`,
    )
    process.exit(1)
  }
}

function parseJsonOutput(stdout) {
  return JSON.parse(stdout.trim())
}

function firstLine(text) {
  return (
    text
      .split('\n')
      .map((line) => line.trim())
      .find(Boolean) ?? 'unknown error'
  )
}

function validateAccount(values, errors, warnings) {
  const envAccountId = process.env.CLOUDFLARE_ACCOUNT_ID
  if (envAccountId) {
    if (!/^[0-9a-f]{32}$/i.test(envAccountId)) {
      errors.push(
        `CLOUDFLARE_ACCOUNT_ID is set to "${envAccountId}", which is not a 32-character hexadecimal account id.`,
      )
      return
    }
    if (envAccountId !== values.accountId) {
      errors.push(
        `Account mismatch: wrangler deploy will use CLOUDFLARE_ACCOUNT_ID ${envAccountId}, but vars.CF_ACCOUNT_ID is ${values.accountId}.`,
      )
      return
    }
  }

  const res = wrangler(['whoami', '--json'], { configPath: null })
  let identity = null
  try {
    identity = parseJsonOutput(res.stdout)
  } catch {
    // handled below
  }
  if (!res.ok || !identity?.loggedIn) {
    errors.push(
      'Wrangler is not authenticated. Run `pnpm exec wrangler login` or export CLOUDFLARE_API_TOKEN before deploying.',
    )
    return
  }

  const accounts = Array.isArray(identity.accounts) ? identity.accounts : []
  if (accounts.length > 0 && !accounts.some((account) => account.id === values.accountId)) {
    errors.push(
      `vars.CF_ACCOUNT_ID (${values.accountId}) is not available to the authenticated credentials. ` +
        `Available accounts: ${accounts.map((account) => `${account.name} (${account.id})`).join(', ')}.`,
    )
    return
  }

  if (!envAccountId && accounts.length > 1) {
    errors.push(
      'These credentials can access multiple Cloudflare accounts and CLOUDFLARE_ACCOUNT_ID is not set, so the deploy target is ambiguous. ' +
        `Export CLOUDFLARE_ACCOUNT_ID=${values.accountId} and retry.`,
    )
    return
  }

  if (accounts.length === 0) {
    warnings.push(
      'The credentials did not list accounts; account ownership could not be fully verified.',
    )
  }
}

function validateD1(values, errors, warnings) {
  const res = wrangler(['d1', 'list', '--json'], { configPath: null })
  if (!res.ok) {
    warnings.push(
      `Could not validate the remote D1 database (${firstLine(res.stderr || res.stdout)}).`,
    )
    return
  }

  let databases
  try {
    databases = parseJsonOutput(res.stdout)
    if (!Array.isArray(databases)) throw new Error('expected an array')
  } catch {
    warnings.push('Could not parse `wrangler d1 list --json`; remote D1 validation was skipped.')
    return
  }

  const byId = databases.find((database) => databaseIdOf(database) === values.databaseId)
  const byName = databases.find((database) => database.name === values.databaseName)
  if (!byId && !byName) {
    errors.push(
      `Neither D1 database "${values.databaseName}" nor database_id ${values.databaseId} exists in the active account. Run \`pnpm run setup\`.`,
    )
    return
  }
  if (byId && byId.name !== values.databaseName) {
    errors.push(
      `Configured database_id ${values.databaseId} belongs to D1 database "${byId.name}", not "${values.databaseName}".`,
    )
  }
  if (byName && databaseIdOf(byName) !== values.databaseId) {
    errors.push(
      `D1 database "${values.databaseName}" exists with id ${databaseIdOf(byName)}, but wrangler.jsonc uses ${values.databaseId}.`,
    )
  }
}

/**
 * Best-effort unapplied-migrations check. Deploying code written for a newer
 * schema against an unmigrated database breaks the app at runtime; the
 * documented order is migrate → deploy. Error only when the check succeeds
 * and definitively finds unapplied files — permission/parse failures degrade
 * to warnings like the other remote checks.
 */
function validateMigrations(values, errors, warnings) {
  const res = wrangler(['d1', 'migrations', 'list', values.databaseName, '--remote'], {
    configPath: null,
  })
  if (!res.ok) {
    warnings.push(
      `Could not check for unapplied D1 migrations (${firstLine(res.stderr || res.stdout)}).`,
    )
    return
  }
  const output = `${res.stdout}\n${res.stderr}`
  if (/no migrations to apply/i.test(output)) return
  const unapplied = [...output.matchAll(/\b\d{4}_[A-Za-z0-9_-]+\.sql\b/g)].map((m) => m[0])
  if (unapplied.length > 0) {
    errors.push(
      `D1 database "${values.databaseName}" has unapplied migrations: ${[...new Set(unapplied)].join(', ')}. ` +
        'The documented order is migrate → deploy: run `pnpm migrate:remote` first.',
    )
  } else {
    warnings.push('Could not parse the unapplied-migrations check output; migration state unknown.')
  }
}

function validateR2(values, errors, warnings) {
  const list = wrangler(['r2', 'bucket', 'list'], { configPath: null })
  if (list.ok) {
    if (!r2BucketListIncludes(list.stdout, values.bucketName)) {
      errors.push(
        `R2 bucket "${values.bucketName}" does not exist in the active account. Run \`pnpm run setup\`.`,
      )
    }
    return
  }

  const info = wrangler(['r2', 'bucket', 'info', values.bucketName, '--json'], { configPath: null })
  if (info.ok) return

  const detail = `${list.stderr}\n${list.stdout}\n${info.stderr}\n${info.stdout}`
  if (/\b404\b|not found|does not exist|no such bucket/i.test(detail)) {
    errors.push(
      `R2 bucket "${values.bucketName}" does not exist in the active account. Run \`pnpm run setup\`.`,
    )
  } else {
    warnings.push(
      `Could not validate remote R2 bucket "${values.bucketName}" (${firstLine(detail)}).`,
    )
  }
}

async function cloudflareApi(values, path, token) {
  const url = `https://api.cloudflare.com/client/v4/accounts/${values.accountId}${path}`
  try {
    const response = await fetch(url, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10_000),
    })
    const body = await response.json().catch(() => null)
    if (!response.ok || body?.success !== true) {
      const apiError = body?.errors?.[0]
      return {
        ok: false,
        detail: apiError
          ? `${apiError.code ?? response.status}: ${apiError.message}`
          : `HTTP ${response.status}`,
      }
    }
    return { ok: true, body }
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) }
  }
}

async function cloudflareApiList(values, path, token) {
  const sep = path.includes('?') ? '&' : '?'
  const first = await cloudflareApi(values, `${path}${sep}page=1&per_page=100`, token)
  if (!first.ok) return first

  const firstResult = Array.isArray(first.body.result) ? first.body.result : []
  const totalPages = first.body.result_info?.total_pages ?? 1
  const all = [...firstResult]
  for (let page = 2; page <= totalPages; page++) {
    const next = await cloudflareApi(values, `${path}${sep}page=${page}&per_page=100`, token)
    if (!next.ok) return next
    if (Array.isArray(next.body.result)) all.push(...next.body.result)
  }
  return { ok: true, result: all }
}

async function validateAccess(values, errors, warnings) {
  if (isBlank(values.accessTeamDomain) || isBlank(values.accessAud)) return

  const token = process.env.CLOUDFLARE_API_TOKEN
  if (!token) {
    warnings.push(
      'Access was validated statically only; export CLOUDFLARE_API_TOKEN with Access read/edit permission to verify team/app/policy ids remotely.',
    )
    return
  }

  const organization = await cloudflareApi(values, '/access/organizations', token)
  if (organization.ok) {
    const actualTeamDomain = organization.body.result?.auth_domain
    if (
      typeof actualTeamDomain === 'string' &&
      normalizeTeamDomain(actualTeamDomain) !== normalizeTeamDomain(values.accessTeamDomain)
    ) {
      errors.push(
        `Access team mismatch: ACCESS_TEAM_DOMAIN is ${normalizeTeamDomain(values.accessTeamDomain)}, but the account team domain is ${actualTeamDomain}.`,
      )
    }
  } else {
    warnings.push(`Could not validate the Access team domain remotely (${organization.detail}).`)
  }

  const apps = await cloudflareApiList(values, '/access/apps', token)
  if (!apps.ok) {
    warnings.push(`Could not validate ACCESS_AUD/app/policy ids remotely (${apps.detail}).`)
    return
  }

  const matchingAud = apps.result.filter((app) => app.aud === values.accessAud)
  if (matchingAud.length === 0) {
    errors.push(
      'ACCESS_AUD does not match any Access application in the configured Cloudflare account.',
    )
    return
  }

  let app = matchingAud[0]
  if (!isBlank(values.accessAppId)) {
    app = matchingAud.find((candidate) => candidate.id === values.accessAppId)
    if (!app) {
      const idExists = apps.result.find((candidate) => candidate.id === values.accessAppId)
      errors.push(
        idExists
          ? `ACCESS_APP_ID ${values.accessAppId} exists, but its AUD does not match ACCESS_AUD.`
          : `ACCESS_APP_ID ${values.accessAppId} does not exist in the configured Cloudflare account.`,
      )
      return
    }
  }

  if (!isBlank(values.accessPolicyId)) {
    const policies = await cloudflareApiList(values, `/access/apps/${app.id}/policies`, token)
    if (!policies.ok) {
      warnings.push(`Could not validate ACCESS_POLICY_ID remotely (${policies.detail}).`)
      return
    }
    const policy = policies.result.find((candidate) => candidate.id === values.accessPolicyId)
    if (!policy) {
      errors.push(
        `ACCESS_POLICY_ID ${values.accessPolicyId} does not exist on Access app "${app.name ?? app.id}".`,
      )
    } else if (policy.decision !== 'allow') {
      errors.push(
        `ACCESS_POLICY_ID ${values.accessPolicyId} is a "${policy.decision}" policy; admin Access sync expects an "allow" policy.`,
      )
    }
  }
}

if (!existsSync(localConfigPath)) {
  fail(
    [
      'wrangler.jsonc does not exist. Run `pnpm run setup` to provision and generate it (or `node scripts/setup/ensure-config.mjs` for local-only development).',
    ],
    [],
  )
}

let config
try {
  config = readConfig(localConfigPath).config
} catch (error) {
  fail([error instanceof Error ? error.message : String(error)], [])
}

const staticCheck = validateStaticConfig(config, {
  requireAccess: !allowIncompleteAccess,
  requireProvisioned: true,
})
const errors = [...staticCheck.errors]
const warnings = [...staticCheck.warnings]

// Local environment hazard, checked even in --offline mode: wrangler honors
// the deprecated CF_ACCOUNT_ID env var as a hidden account-selection input
// that can steer deploys independently of this validation.
if (process.env.CF_ACCOUNT_ID) {
  errors.push(
    'The deprecated CF_ACCOUNT_ID environment variable is set. Wrangler still honors it as a hidden account-selection input, ' +
      'which can steer deploys independently of validation. Unset it and export CLOUDFLARE_ACCOUNT_ID instead.',
  )
}

// Overlay/template drift: the gitignored overlay is created once, but the
// template keeps evolving upstream. Missing crons, routes, or vars are not
// fatal, yet they silently disable operational behavior — warn loudly and
// point at the repair command.
try {
  const { config: templateConfig } = readConfig(templateConfigPath)
  const drift = overlayDriftProblems(templateConfig, config)
  if (drift.length > 0) {
    warnings.push(
      'wrangler.jsonc has drifted from the current template (run `pnpm config:sync` to repair):',
      ...drift.map((problem) => `  ${problem}`),
    )
  }
} catch {
  warnings.push('Could not compare wrangler.jsonc against the template; drift check skipped.')
}

if (errors.length === 0 && !offline) {
  validateAccount(staticCheck.values, errors, warnings)
  if (errors.length === 0) {
    validateD1(staticCheck.values, errors, warnings)
    validateR2(staticCheck.values, errors, warnings)
    validateMigrations(staticCheck.values, errors, warnings)
    await validateAccess(staticCheck.values, errors, warnings)
  }
}

if (errors.length === 0 && offline) {
  warnings.push('Remote Cloudflare validation was skipped because --offline was passed.')
}

fail(errors, warnings)
process.stdout.write(
  allowIncompleteAccess
    ? 'Config validation passed for a bootstrap deploy (Access may still be incomplete).\n'
    : 'Config validation passed.\n',
)
