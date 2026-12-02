import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))

export const repoRoot = resolve(__dirname, '../..')
export const templateConfigPath = resolve(repoRoot, 'wrangler.template.jsonc')
export const localConfigPath = resolve(repoRoot, 'wrangler.jsonc')

export const PLACEHOLDER_DATABASE_ID = '00000000-0000-0000-0000-000000000000'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ACCOUNT_ID_RE = /^[0-9a-f]{32}$/i
const ACCESS_AUD_RE = /^[0-9a-f]{64}$/i
const HOST_RE = /^[a-z0-9.-]+(?::\d+)?$/i

function stripAnsi(value) {
  return value.replace(/\u001b(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g, '')
}

/** Run wrangler, capturing stdout. Returns { ok, stdout, stderr }. */
export function wrangler(args, { capture = true, configPath = localConfigPath } = {}) {
  const configArgs = configPath ? ['--config', configPath] : []
  const res = spawnSync('pnpm', ['exec', 'wrangler', ...args, ...configArgs], {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: capture ? 'pipe' : 'inherit',
  })
  return {
    ok: res.status === 0,
    stdout: stripAnsi(res.stdout ?? ''),
    stderr: stripAnsi(res.stderr ?? ''),
  }
}

function stripLineAndBlockComments(source) {
  let out = ''
  let inString = false
  let escaped = false
  let inLineComment = false
  let inBlockComment = false

  for (let i = 0; i < source.length; i++) {
    const ch = source[i]
    const next = source[i + 1]

    if (inLineComment) {
      if (ch === '\n' || ch === '\r') {
        inLineComment = false
        out += ch
      }
      continue
    }

    if (inBlockComment) {
      if (ch === '\n' || ch === '\r') out += ch
      if (ch === '*' && next === '/') {
        inBlockComment = false
        i++
      }
      continue
    }

    if (inString) {
      out += ch
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }

    if (ch === '"') {
      inString = true
      out += ch
      continue
    }
    if (ch === '/' && next === '/') {
      inLineComment = true
      i++
      continue
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true
      i++
      continue
    }
    out += ch
  }

  return out
}

function stripTrailingCommas(source) {
  let out = ''
  let inString = false
  let escaped = false

  for (let i = 0; i < source.length; i++) {
    const ch = source[i]

    if (inString) {
      out += ch
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }

    if (ch === '"') {
      inString = true
      out += ch
      continue
    }

    if (ch === ',') {
      let j = i + 1
      while (j < source.length && /\s/.test(source[j])) j++
      if (source[j] === '}' || source[j] === ']') continue
    }

    out += ch
  }

  return out
}

/** Parse the small JSONC subset used by wrangler config files (comments + trailing commas). */
export function parseJsonc(source, label = 'JSONC') {
  const json = stripTrailingCommas(stripLineAndBlockComments(source))
  try {
    return JSON.parse(json)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`Could not parse ${label}: ${message}`, { cause: error })
  }
}

export function readConfig(path = localConfigPath) {
  const raw = readFileSync(path, 'utf8')
  return { raw, config: parseJsonc(raw, path) }
}

export function writeConfig(path, raw) {
  writeFileSync(path, raw)
}

export function extractConfigValues(config) {
  const d1 = Array.isArray(config.d1_databases)
    ? config.d1_databases.find((binding) => binding.binding === 'DB')
    : undefined
  const r2 = Array.isArray(config.r2_buckets)
    ? config.r2_buckets.find((binding) => binding.binding === 'MEDIA_BUCKET')
    : undefined
  const vars = config.vars && typeof config.vars === 'object' ? config.vars : {}

  return {
    workerName: typeof config.name === 'string' ? config.name : '',
    databaseName: typeof d1?.database_name === 'string' ? d1.database_name : '',
    databaseId: typeof d1?.database_id === 'string' ? d1.database_id : '',
    migrationsDir: typeof d1?.migrations_dir === 'string' ? d1.migrations_dir : '',
    bucketName: typeof r2?.bucket_name === 'string' ? r2.bucket_name : '',
    bucketNameVar: typeof vars.R2_BUCKET_NAME === 'string' ? vars.R2_BUCKET_NAME : '',
    accountId: typeof vars.CF_ACCOUNT_ID === 'string' ? vars.CF_ACCOUNT_ID : '',
    maxUploadBytes: typeof vars.MAX_UPLOAD_BYTES === 'string' ? vars.MAX_UPLOAD_BYTES : '',
    accessTeamDomain: typeof vars.ACCESS_TEAM_DOMAIN === 'string' ? vars.ACCESS_TEAM_DOMAIN : '',
    accessAud: typeof vars.ACCESS_AUD === 'string' ? vars.ACCESS_AUD : '',
    accessAppId: typeof vars.ACCESS_APP_ID === 'string' ? vars.ACCESS_APP_ID : '',
    accessPolicyId: typeof vars.ACCESS_POLICY_ID === 'string' ? vars.ACCESS_POLICY_ID : '',
    hasD1Binding: Boolean(d1),
    hasR2Binding: Boolean(r2),
    hasDatabaseIdField: Boolean(d1 && Object.prototype.hasOwnProperty.call(d1, 'database_id')),
    databaseIdIsString: typeof d1?.database_id === 'string',
    hasAccountIdField: Object.prototype.hasOwnProperty.call(vars, 'CF_ACCOUNT_ID'),
    accountIdIsString: typeof vars.CF_ACCOUNT_ID === 'string',
    hasMaxUploadBytesField: Object.prototype.hasOwnProperty.call(vars, 'MAX_UPLOAD_BYTES'),
    maxUploadBytesIsString: typeof vars.MAX_UPLOAD_BYTES === 'string',
  }
}

export function isBlank(value) {
  return typeof value !== 'string' || value.trim() === ''
}

export function isPlaceholderDatabaseId(value) {
  return isBlank(value) || value.toLowerCase() === PLACEHOLDER_DATABASE_ID
}

export function normalizeTeamDomain(value) {
  return value
    .trim()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
    .replace(/\/+$/, '')
}

function validateAccessValues(values, requireAccess, errors, warnings) {
  const teamBlank = isBlank(values.accessTeamDomain)
  const audBlank = isBlank(values.accessAud)

  if (requireAccess && (teamBlank || audBlank)) {
    errors.push(
      'ACCESS_TEAM_DOMAIN and ACCESS_AUD must be set before a full deploy. ' +
        'For the first pre-Access deploy, use `pnpm run deploy:bootstrap`, then configure Access and redeploy.',
    )
  } else if (!requireAccess && teamBlank && audBlank) {
    warnings.push(
      'Cloudflare Access is not configured yet. This is expected only for the initial bootstrap deploy.',
    )
  } else if (teamBlank !== audBlank) {
    errors.push('ACCESS_TEAM_DOMAIN and ACCESS_AUD must either both be set or both be blank.')
  }

  if (!teamBlank) {
    const teamDomain = normalizeTeamDomain(values.accessTeamDomain)
    if (!HOST_RE.test(teamDomain) || teamDomain.includes('..')) {
      errors.push(
        `ACCESS_TEAM_DOMAIN must be a bare host such as your-team.cloudflareaccess.com; got "${values.accessTeamDomain}".`,
      )
    }
  }

  if (!audBlank && !ACCESS_AUD_RE.test(values.accessAud)) {
    errors.push(
      'ACCESS_AUD must be the 64-character hexadecimal Audience tag from the Access application.',
    )
  }

  const appBlank = isBlank(values.accessAppId)
  const policyBlank = isBlank(values.accessPolicyId)
  if (!appBlank && !UUID_RE.test(values.accessAppId)) {
    errors.push('ACCESS_APP_ID must be a UUID when set.')
  }
  if (!policyBlank && !UUID_RE.test(values.accessPolicyId)) {
    errors.push('ACCESS_POLICY_ID must be a UUID when set.')
  }
}

/** Same decimal positive-safe-integer semantics as packages/shared/src/config.ts. */
function isPositiveIntegerString(value) {
  const trimmed = value.trim()
  if (!/^\d+$/.test(trimmed)) return false
  const parsed = Number(trimmed)
  return Number.isSafeInteger(parsed) && parsed > 0
}

/**
 * Dev-stub vars must never be deployed: DEV_STUB_ACCESS=true disables all
 * authentication, and wrangler only deploys vars declared in wrangler.jsonc,
 * so their presence there can never be legitimate. (.dev.vars is exempt —
 * `wrangler dev` reads it, `wrangler deploy` never uploads it.)
 */
export function devStubVarProblems(config) {
  const vars = config.vars && typeof config.vars === 'object' ? config.vars : {}
  return Object.keys(vars)
    .filter((key) => /^dev_stub/i.test(key))
    .map(
      (key) =>
        `vars.${key} is a local-dev auth bypass and must never be deployed. Remove it from wrangler.jsonc ` +
        '(it belongs in the gitignored .dev.vars, which wrangler never deploys).',
    )
}

/**
 * Validate local cross-field consistency. Remote ownership/existence checks live in
 * validate-config.mjs because they need authenticated Cloudflare access.
 */
export function validateStaticConfig(
  config,
  { requireAccess = true, requireProvisioned = true } = {},
) {
  const errors = []
  const warnings = []
  const values = extractConfigValues(config)

  errors.push(...devStubVarProblems(config))

  if (isBlank(values.workerName)) errors.push('The Worker "name" field is missing or blank.')
  if (!values.hasD1Binding) {
    errors.push('Missing a d1_databases entry with binding "DB".')
  }
  if (!values.hasR2Binding) {
    errors.push('Missing an r2_buckets entry with binding "MEDIA_BUCKET".')
  }

  if (values.hasD1Binding) {
    if (isBlank(values.databaseName))
      errors.push('d1_databases[DB].database_name is missing or blank.')
    if (!values.hasDatabaseIdField) {
      errors.push(
        'd1_databases[DB].database_id is missing; restore it from wrangler.template.jsonc.',
      )
    } else if (!values.databaseIdIsString) {
      errors.push('d1_databases[DB].database_id must be a string.')
    } else if (isPlaceholderDatabaseId(values.databaseId)) {
      if (requireProvisioned) {
        errors.push(
          'd1_databases[DB].database_id is still the template placeholder. Run `pnpm run setup` to provision this account.',
        )
      }
    } else if (!UUID_RE.test(values.databaseId)) {
      errors.push(`d1_databases[DB].database_id must be a UUID; got "${values.databaseId}".`)
    }
  }

  if (values.hasR2Binding) {
    if (isBlank(values.bucketName))
      errors.push('r2_buckets[MEDIA_BUCKET].bucket_name is missing or blank.')
    if (isBlank(values.bucketNameVar)) {
      errors.push('vars.R2_BUCKET_NAME is missing or blank.')
    } else if (!isBlank(values.bucketName) && values.bucketName !== values.bucketNameVar) {
      errors.push(
        `R2 bucket mismatch: r2_buckets[MEDIA_BUCKET].bucket_name is "${values.bucketName}" but vars.R2_BUCKET_NAME is "${values.bucketNameVar}".`,
      )
    }
  }

  if (!values.hasAccountIdField) {
    errors.push('vars.CF_ACCOUNT_ID is missing; restore it from wrangler.template.jsonc.')
  } else if (!values.accountIdIsString) {
    errors.push('vars.CF_ACCOUNT_ID must be a string.')
  } else if (isBlank(values.accountId)) {
    if (requireProvisioned) {
      errors.push(
        'vars.CF_ACCOUNT_ID is blank. Run `pnpm run setup` to write the active account id.',
      )
    }
  } else if (!ACCOUNT_ID_RE.test(values.accountId)) {
    errors.push(
      `vars.CF_ACCOUNT_ID must be a 32-character hexadecimal account id; got "${values.accountId}".`,
    )
  }

  if (!values.hasMaxUploadBytesField) {
    errors.push('vars.MAX_UPLOAD_BYTES is missing; restore it from wrangler.template.jsonc.')
  } else if (!values.maxUploadBytesIsString) {
    errors.push('vars.MAX_UPLOAD_BYTES must be a string containing a positive integer byte count.')
  } else if (!isPositiveIntegerString(values.maxUploadBytes)) {
    errors.push(
      `vars.MAX_UPLOAD_BYTES must be a positive safe integer encoded as decimal digits; got "${values.maxUploadBytes}".`,
    )
  }

  validateAccessValues(values, requireAccess, errors, warnings)
  return { errors, warnings, values }
}

export function databaseIdOf(database) {
  return database.uuid ?? database.database_id ?? null
}

export function r2BucketListIncludes(output, bucketName) {
  const labelledNames = [...output.matchAll(/^name:\s*(.+)$/gim)].map((match) => match[1].trim())
  const names =
    labelledNames.length > 0 ? labelledNames : output.split(/\s+/).map((part) => part.trim())
  return names.includes(bucketName)
}

/** Detect values that cannot belong to the authenticated account/resources. */
export function foreignConfigProblems(values, accountId, databases) {
  const problems = []

  if (!isBlank(values.accountId) && values.accountId !== accountId) {
    problems.push(
      `vars.CF_ACCOUNT_ID is ${values.accountId}, but the active Cloudflare account is ${accountId}.`,
    )
  }

  if (!isPlaceholderDatabaseId(values.databaseId)) {
    const byId = databases.find((database) => databaseIdOf(database) === values.databaseId)
    const byName = databases.find((database) => database.name === values.databaseName)
    if (!byId) {
      problems.push(
        `d1_databases[DB].database_id is ${values.databaseId}, but no database with that id exists in the active account.`,
      )
    } else if (byId.name !== values.databaseName) {
      problems.push(
        `database_id ${values.databaseId} belongs to D1 database "${byId.name}", not "${values.databaseName}".`,
      )
    }
    if (byName && databaseIdOf(byName) !== values.databaseId) {
      problems.push(
        `D1 database "${values.databaseName}" exists with id ${databaseIdOf(byName)}, which does not match configured database_id ${values.databaseId}.`,
      )
    }
  }

  return problems
}

/** Deployment-specific values that must never appear in the committed template. */
export function templatePersonalizationProblems(config) {
  const values = extractConfigValues(config)
  const problems = []

  if (!isPlaceholderDatabaseId(values.databaseId)) {
    problems.push(
      `d1_databases[DB].database_id contains deployment-specific value "${values.databaseId}"`,
    )
  }
  if (!isBlank(values.accountId)) {
    problems.push(`vars.CF_ACCOUNT_ID contains deployment-specific value "${values.accountId}"`)
  }
  if (!isBlank(values.accessTeamDomain)) {
    problems.push(
      `vars.ACCESS_TEAM_DOMAIN contains deployment-specific value "${values.accessTeamDomain}"`,
    )
  }
  if (!isBlank(values.accessAud)) {
    problems.push('vars.ACCESS_AUD contains a deployment-specific Audience tag')
  }
  if (!isBlank(values.accessAppId)) {
    problems.push(`vars.ACCESS_APP_ID contains deployment-specific value "${values.accessAppId}"`)
  }
  if (!isBlank(values.accessPolicyId)) {
    problems.push(
      `vars.ACCESS_POLICY_ID contains deployment-specific value "${values.accessPolicyId}"`,
    )
  }

  return problems
}

export function ensureLocalConfig({ log = true } = {}) {
  if (existsSync(localConfigPath)) {
    // Parse it now so a malformed overlay fails with a useful path before wrangler runs.
    readConfig(localConfigPath)
    return { created: false, path: localConfigPath }
  }

  const { config } = readConfig(templateConfigPath)
  const problems = templatePersonalizationProblems(config)
  if (problems.length > 0) {
    throw new Error(
      [
        'wrangler.template.jsonc contains deployment-specific identifiers and cannot be used as a clean template:',
        ...problems.map((problem) => `  - ${problem}`),
        'Restore empty/placeholder values in the template, or create wrangler.jsonc manually from a known-clean copy.',
      ].join('\n'),
    )
  }

  copyFileSync(templateConfigPath, localConfigPath)
  if (log) {
    process.stdout.write(
      '  created wrangler.jsonc from wrangler.template.jsonc (gitignored local overlay)\n',
    )
  }
  return { created: true, path: localConfigPath }
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Replace one simple string field in JSONC while preserving comments and formatting. */
export function replaceConfigStringField(raw, key, value, label = localConfigPath) {
  const pattern = new RegExp(`("${escapeRegExp(key)}"\\s*:\\s*")([^"\\\\]*)(")`)
  if (!pattern.test(raw)) {
    throw new Error(`Could not find string field "${key}" in ${label}`)
  }
  return raw.replace(pattern, (_match, prefix, _oldValue, suffix) => `${prefix}${value}${suffix}`)
}
