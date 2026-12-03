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
    mcpEnabled: typeof vars.MCP_ENABLED === 'string' ? vars.MCP_ENABLED : '',
    mcpMaxResourceBytes:
      typeof vars.MCP_MAX_RESOURCE_BYTES === 'string' ? vars.MCP_MAX_RESOURCE_BYTES : '',
    hasMcpMaxResourceBytesField: Object.prototype.hasOwnProperty.call(
      vars,
      'MCP_MAX_RESOURCE_BYTES',
    ),
    hasMcpEnabledField: Object.prototype.hasOwnProperty.call(vars, 'MCP_ENABLED'),
    runWorkerFirst: (() => {
      const rwf = config.assets?.run_worker_first
      const entries = Array.isArray(rwf) ? rwf : Array.isArray(rwf?.include) ? rwf.include : []
      return entries.filter((entry) => typeof entry === 'string')
    })(),
    hasRunWorkerFirst:
      config.assets?.run_worker_first !== undefined && config.assets?.run_worker_first !== null,
    topLevelAccountId: typeof config.account_id === 'string' ? config.account_id : '',
    hasTopLevelAccountId: Object.prototype.hasOwnProperty.call(config, 'account_id'),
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

/** All vars blocks in the config: top-level plus any env-specific overrides. */
function allVarsBlocks(config) {
  const blocks = []
  if (config.vars && typeof config.vars === 'object') {
    blocks.push({ label: 'vars', vars: config.vars })
  }
  if (config.env && typeof config.env === 'object') {
    for (const [envName, envConfig] of Object.entries(config.env)) {
      if (
        envConfig &&
        typeof envConfig === 'object' &&
        envConfig.vars &&
        typeof envConfig.vars === 'object'
      ) {
        blocks.push({ label: `env.${envName}.vars`, vars: envConfig.vars })
      }
    }
  }
  return blocks
}

/**
 * Dev-stub vars must never be deployed: DEV_STUB_ACCESS=true disables all
 * authentication, and wrangler only deploys vars declared in wrangler.jsonc,
 * so their presence there can never be legitimate. (.dev.vars is exempt —
 * `wrangler dev` reads it, `wrangler deploy` never uploads it.)
 */
export function devStubVarProblems(config) {
  return allVarsBlocks(config).flatMap(({ label, vars }) =>
    Object.keys(vars)
      .filter((key) => /^dev_stub/i.test(key))
      .map(
        (key) =>
          `${label}.${key} is a local-dev auth bypass and must never be deployed. Remove it from wrangler.jsonc ` +
          '(it belongs in the gitignored .dev.vars, which wrangler never deploys).',
      ),
  )
}

/**
 * Keys whose values are real secrets in this architecture. Wrangler vars are
 * plaintext — visible in the dashboard, API responses, and account exports —
 * so secrets in them are leaked by design. These must go through
 * `wrangler secret put` / `.dev.vars` instead.
 */
export const PROHIBITED_SECRET_VAR_KEYS = [
  'CLOUDFLARE_API_TOKEN',
  'R2_ACCESS_KEY_ID',
  'R2_SECRET_ACCESS_KEY',
]

export function secretVarProblems(config) {
  return allVarsBlocks(config).flatMap(({ label, vars }) =>
    Object.keys(vars)
      .filter((key) => PROHIBITED_SECRET_VAR_KEYS.includes(key))
      .map(
        (key) =>
          `${label}.${key} is a secret and must never be deployed as a plaintext var. Remove it from wrangler.jsonc ` +
          'and use `wrangler secret put` (production) or the gitignored .dev.vars (local dev) instead.',
      ),
  )
}

/**
 * Heuristic for secrets beyond the known keys: names that strongly suggest a
 * credential. Warning-only — some legitimate non-secret names could match.
 */
const SECRETISH_KEY_RE = /(?:^|_)(?:SECRET|PASSWORD|PRIVATE_KEY)(?:_|$)/i

export function secretishVarWarnings(config) {
  return allVarsBlocks(config).flatMap(({ label, vars }) =>
    Object.keys(vars)
      .filter(
        (key) =>
          SECRETISH_KEY_RE.test(key) &&
          !/^dev_stub/i.test(key) &&
          !PROHIBITED_SECRET_VAR_KEYS.includes(key),
      )
      .map(
        (key) =>
          `${label}.${key} looks like a secret by name; wrangler vars are plaintext. ` +
          'If it is a credential, move it to `wrangler secret put` / .dev.vars.',
      ),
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
  errors.push(...secretVarProblems(config))
  warnings.push(...secretishVarWarnings(config))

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

  // Architecture invariant: without /api/* in run_worker_first the API itself
  // falls through to the SPA fallback and every endpoint serves index.html.
  if (!values.runWorkerFirst.includes('/api/*')) {
    errors.push(
      'assets.run_worker_first does not include "/api/*", so API requests would serve the SPA instead of the Worker. ' +
        'Restore the routing from wrangler.template.jsonc (or run `pnpm config:sync`).',
    )
  }

  // An enabled MCP endpoint without worker-first routing is silently broken:
  // /mcp falls through to static assets and serves the SPA instead of the API.
  if (values.mcpEnabled === 'true' && !values.runWorkerFirst.includes('/mcp')) {
    errors.push(
      'vars.MCP_ENABLED is "true" but assets.run_worker_first does not include "/mcp", so the endpoint would serve the SPA instead of the MCP API. ' +
        'Run `pnpm config:sync` to repair the overlay routing, or set MCP_ENABLED to "false".',
    )
  }

  if (values.hasMcpEnabledField && !['true', 'false', ''].includes(values.mcpEnabled)) {
    errors.push(`vars.MCP_ENABLED must be exactly "true" or "false"; got "${values.mcpEnabled}".`)
  }

  if (
    values.hasMcpMaxResourceBytesField &&
    values.mcpMaxResourceBytes !== '' &&
    !isPositiveIntegerString(values.mcpMaxResourceBytes)
  ) {
    errors.push(
      `vars.MCP_MAX_RESOURCE_BYTES must be a positive safe integer encoded as decimal digits; got "${values.mcpMaxResourceBytes}".`,
    )
  }

  // Top-level account_id is a legacy/foreign-config steering input wrangler
  // honors at deploy time. The canonical mechanism here is vars.CF_ACCOUNT_ID
  // (provisioned by setup); a conflicting account_id would silently steer
  // wrangler commands to a different account than validation reasons about.
  if (
    values.hasTopLevelAccountId &&
    !isBlank(values.topLevelAccountId) &&
    !isBlank(values.accountId) &&
    values.topLevelAccountId !== values.accountId
  ) {
    errors.push(
      `top-level account_id (${values.topLevelAccountId}) conflicts with vars.CF_ACCOUNT_ID (${values.accountId}). ` +
        'Remove the top-level account_id — wrangler.jsonc in this project steers account selection through vars.CF_ACCOUNT_ID plus CLOUDFLARE_ACCOUNT_ID.',
    )
  }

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

// --- Minimal JSONC top-level scanner ------------------------------------------
//
// The sync merge needs to splice whole structural values (objects/arrays) into
// template text without losing the template's comments. That requires knowing
// where each top-level key's value span is — with correct handling of strings
// and both comment styles. This scanner is deliberately small: it only records
// depth-1 object keys and the root brace positions, which is all the merge needs.

/**
 * Scan JSONC source for top-level object keys.
 * Returns {
 *   keys: Map<string, { valueStart: number, valueEnd: number }>,
 *   rootOpen: number,   // index just past the root "{"
 *   rootClose: number,  // index of the root "}"
 * } — positions are offsets into the original raw text.
 */
export function scanTopLevelKeys(raw) {
  const keys = new Map()
  let depth = 0
  let rootOpen = -1
  let rootClose = -1
  let i = 0

  const length = raw.length

  function skipString(start) {
    // start points at the opening quote; returns index just past the close quote.
    let j = start + 1
    while (j < length) {
      const ch = raw[j]
      if (ch === '\\') j += 2
      else if (ch === '"') return j + 1
      else j += 1
    }
    return j
  }

  function skipWhitespaceAndComments(start) {
    let j = start
    for (;;) {
      while (j < length && /\s/.test(raw[j])) j += 1
      if (raw[j] === '/' && raw[j + 1] === '/') {
        while (j < length && raw[j] !== '\n') j += 1
        continue
      }
      if (raw[j] === '/' && raw[j + 1] === '*') {
        j += 2
        while (j < length && !(raw[j] === '*' && raw[j + 1] === '/')) j += 1
        j += 2
        continue
      }
      return j
    }
  }

  function scanValue(start) {
    // Returns the index just past the value beginning at start.
    const ch = raw[start]
    if (ch === '"') return skipString(start)
    if (ch === '{' || ch === '[') {
      const open = ch
      const close = open === '{' ? '}' : ']'
      let inner = 1
      let j = start + 1
      while (j < length && inner > 0) {
        const c = raw[j]
        if (c === '"') {
          j = skipString(j)
          continue
        }
        if (c === '/' && raw[j + 1] === '/') {
          while (j < length && raw[j] !== '\n') j += 1
          continue
        }
        if (c === '/' && raw[j + 1] === '*') {
          j += 2
          while (j < length && !(raw[j] === '*' && raw[j + 1] === '/')) j += 1
          j += 2
          continue
        }
        if (c === open) inner += 1
        else if (c === close) inner -= 1
        j += 1
      }
      return j
    }
    // scalar: number/true/false/null — ends at delimiter
    let j = start
    while (j < length && !/[\s,}\]]/.test(raw[j])) j += 1
    return j
  }

  while (i < length) {
    const ch = raw[i]
    if (ch === '"') {
      const stringEnd = skipString(i)
      if (depth === 1) {
        const afterString = skipWhitespaceAndComments(stringEnd)
        if (raw[afterString] === ':') {
          const key = raw.slice(i + 1, stringEnd - 1)
          const valueStart = skipWhitespaceAndComments(afterString + 1)
          const valueEnd = scanValue(valueStart)
          if (!keys.has(key)) keys.set(key, { valueStart, valueEnd })
          i = valueEnd
          continue
        }
      }
      i = stringEnd
      continue
    }
    if (ch === '/' && raw[i + 1] === '/') {
      while (i < length && raw[i] !== '\n') i += 1
      continue
    }
    if (ch === '/' && raw[i + 1] === '*') {
      i += 2
      while (i < length && !(raw[i] === '*' && raw[i + 1] === '/')) i += 1
      i += 2
      continue
    }
    if (ch === '{') {
      depth += 1
      if (depth === 1 && rootOpen === -1) rootOpen = i + 1
      i += 1
      continue
    }
    if (ch === '[') {
      // arrays do not change object depth for key scanning purposes; but
      // top-level keys only exist inside objects, and bracketed arrays at
      // depth>=1 can contain objects — track them so braces inside arrays
      // are not mistaken for depth-1 object keys. Since object keys at depth
      // 1 are only directly inside the root object, treat array nesting as
      // opaque: skip balanced brackets wholesale.
      i = scanValue(i)
      continue
    }
    if (ch === '}') {
      if (depth === 1) rootClose = i
      depth -= 1
      i += 1
      continue
    }
    i += 1
  }

  return { keys, rootOpen, rootClose }
}

/** Deep equality for plain JSON values (objects compare key-order-independently). */
export function jsonValueEquals(a, b) {
  if (a === b) return true
  if (typeof a !== typeof b || a === null || b === null) return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    return a.every((entry, index) => jsonValueEquals(entry, b[index]))
  }
  if (typeof a === 'object') {
    const aKeys = Object.keys(a)
    const bKeys = Object.keys(b)
    if (aKeys.length !== bKeys.length) return false
    return aKeys.every(
      (key) => Object.prototype.hasOwnProperty.call(b, key) && jsonValueEquals(a[key], b[key]),
    )
  }
  return false
}

/** Replace the value span of an existing top-level key in raw JSONC text. */
export function replaceTopLevelValue(raw, scan, key, serializedValue) {
  const span = scan.keys.get(key)
  if (!span) throw new Error(`top-level key "${key}" not found`)
  return raw.slice(0, span.valueStart) + serializedValue + raw.slice(span.valueEnd)
}

/**
 * Inject new top-level key/value pairs just before the root closing brace.
 * `entries` is a list of [key, serializedValue] pairs grouped under one marker
 * comment so re-syncs are positionally stable. JSONC trailing commas make the
 * comma handling trivial.
 */
export function injectTopLevelValues(raw, scan, entries, markerComment) {
  if (entries.length === 0) return raw
  const before = raw.slice(0, scan.rootClose).replace(/\s+$/, '')
  const after = raw.slice(scan.rootClose)
  const needsComma = !before.endsWith('{') && !before.endsWith(',')
  const head = needsComma ? before + ',' : before
  const block =
    '\n\n  ' +
    markerComment +
    '\n' +
    entries.map(([key, value]) => `  "${key}": ${value}`).join(',\n') +
    '\n'
  return head + block + after
}

// --- Operator overlay sync & drift -------------------------------------------
//
// The gitignored wrangler.jsonc overlay is created once from the template, but
// the template keeps evolving upstream (new routes, cron triggers, vars). A
// `git pull` never touches the overlay, so existing deployments silently drift:
// they miss new run_worker_first routes, reconciliation crons, and new vars.
// syncOverlayConfig rebuilds the overlay from the current template — gaining
// every upstream structural change — while carrying operator values forward.
// overlayDriftProblems powers the deploy-time warning that tells operators a
// sync is needed.

/**
 * Rebuild an operator overlay from the current template, preserving
 * deployment-specific values. Pure: nothing is written here.
 *
 * Returns {
 *   raw: string,          // merged overlay source text (template formatting/comments)
 *   preserved: string[],  // operator values carried forward (human-readable)
 *   dropped: string[],    // overlay vars unknown to the template — intentionally dropped
 *   errors: string[],     // values that could not be carried; caller must not write
 *   changed: boolean,     // whether raw differs from overlayRaw
 * }
 */
/**
 * Top-level structural keys that document operator-tunable behavior. Unlike
 * upstream-evolved structure (routing, bindings, compatibility), these are
 * deliberate knobs — sync carries the operator's versions forward instead of
 * resetting them to template defaults:
 * - `triggers`: reconcile cadence (DEPLOY.md documents lowering it for large buckets)
 * - `limits`: cpu_ms headroom for large archives (template ships it commented)
 * - `routes`/`route`/`workers_dev`: custom-domain deployment shape
 */
export const STRUCTURAL_CARRIED_KEYS = ['triggers', 'limits', 'routes', 'route', 'workers_dev']

export function syncOverlayConfig(
  templateRaw,
  overlayRaw,
  { overlayLabel = 'wrangler.jsonc' } = {},
) {
  const template = parseJsonc(templateRaw, 'wrangler.template.jsonc')
  const overlay = parseJsonc(overlayRaw, overlayLabel)
  const templateValues = extractConfigValues(template)
  const overlayValues = extractConfigValues(overlay)

  let next = templateRaw
  const preserved = []
  const dropped = []
  const droppedStructural = []
  const errors = []

  const patch = (key, value, what) => {
    try {
      next = replaceConfigStringField(next, key, value, 'wrangler.template.jsonc')
      preserved.push(what)
    } catch (error) {
      errors.push(
        `could not carry forward ${what}: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  // Top-level structural identity: worker name, D1 database name/id, R2 bucket
  // binding name. Blank/placeholder overlay values mean "never provisioned/
  // customized" — the template default is already correct for those.
  if (
    !isBlank(overlayValues.workerName) &&
    overlayValues.workerName !== templateValues.workerName
  ) {
    patch('name', overlayValues.workerName, `worker name "${overlayValues.workerName}"`)
  }
  if (
    !isBlank(overlayValues.databaseName) &&
    overlayValues.databaseName !== templateValues.databaseName
  ) {
    patch(
      'database_name',
      overlayValues.databaseName,
      `D1 database name "${overlayValues.databaseName}"`,
    )
  }
  if (
    !isPlaceholderDatabaseId(overlayValues.databaseId) &&
    overlayValues.databaseId !== templateValues.databaseId
  ) {
    patch('database_id', overlayValues.databaseId, `D1 database_id ${overlayValues.databaseId}`)
  }
  if (
    !isBlank(overlayValues.bucketName) &&
    overlayValues.bucketName !== templateValues.bucketName
  ) {
    patch('bucket_name', overlayValues.bucketName, `R2 bucket name "${overlayValues.bucketName}"`)
  }

  // vars: carry forward every overlay value whose key the template still knows.
  // Keys the template dropped are intentionally dropped here too — they are
  // almost always dead config from an older template generation (the sync
  // report lists them so deliberate fork customizations can be re-added).
  const templateVars = template.vars && typeof template.vars === 'object' ? template.vars : {}
  const overlayVars = overlay.vars && typeof overlay.vars === 'object' ? overlay.vars : {}
  for (const [key, value] of Object.entries(overlayVars)) {
    if (!Object.prototype.hasOwnProperty.call(templateVars, key)) {
      dropped.push(key)
      continue
    }
    if (typeof value !== 'string') {
      errors.push(`vars.${key} is not a string in the existing overlay; refusing to guess`)
      continue
    }
    if (value === templateVars[key]) continue
    const display = value === '' ? '(blank)' : value
    patch(key, value, `vars.${key} = ${display}`)
  }

  // Structural operator customizations: carry depth-1 keys the operator
  // deliberately tuned. Template keys are replaced in place when they exist
  // uncommented (triggers); keys the template only hints at in comments
  // (limits) or never mentions (routes/workers_dev) are injected as a group.
  const templateScan = scanTopLevelKeys(next)
  const overlayScan = scanTopLevelKeys(overlayRaw)
  const injections = []
  for (const key of STRUCTURAL_CARRIED_KEYS) {
    if (!overlayScan.keys.has(key)) continue
    const overlayValue = overlay[key]
    if (overlayValue === undefined) continue
    const templateHasKey = templateScan.keys.has(key)
    const templateValue = template[key]
    if (templateHasKey && jsonValueEquals(overlayValue, templateValue)) continue
    const serialized = JSON.stringify(overlayValue)
    try {
      if (templateHasKey) {
        next = replaceTopLevelValue(next, scanTopLevelKeys(next), key, serialized)
      } else {
        injections.push([key, serialized])
      }
      preserved.push(`${key} (operator-customized)`)
    } catch (error) {
      errors.push(
        `could not carry forward top-level "${key}": ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
  if (injections.length > 0) {
    next = injectTopLevelValues(
      next,
      scanTopLevelKeys(next),
      injections,
      '// Operator customizations carried forward by config:sync:',
    )
  }

  // Any other top-level keys the overlay has but the template does not are
  // fork-only additions; they are dropped by the rebuild and reported so a
  // deliberate customization is never silently lost.
  for (const key of overlayScan.keys.keys()) {
    if (key === '$schema') continue
    if (templateScan.keys.has(key)) continue
    if (STRUCTURAL_CARRIED_KEYS.includes(key)) continue
    droppedStructural.push(key)
  }

  return {
    raw: next,
    preserved,
    dropped,
    droppedStructural,
    errors,
    changed: next !== overlayRaw,
  }
}

/**
 * Structural drift between the committed template and the operator overlay:
 * upstream additions the overlay is missing. These are warnings, not errors —
 * the overlay still works, but reconciliation crons, routes, or new tunables
 * are absent until the operator runs `pnpm config:sync`.
 */
export function overlayDriftProblems(templateConfig, overlayConfig) {
  const problems = []

  if (
    typeof templateConfig.compatibility_date === 'string' &&
    typeof overlayConfig.compatibility_date === 'string' &&
    templateConfig.compatibility_date !== overlayConfig.compatibility_date
  ) {
    problems.push(
      `compatibility_date is ${overlayConfig.compatibility_date}, but the template now uses ${templateConfig.compatibility_date}.`,
    )
  }

  const templateFlags = Array.isArray(templateConfig.compatibility_flags)
    ? templateConfig.compatibility_flags
    : []
  const overlayFlags = Array.isArray(overlayConfig.compatibility_flags)
    ? overlayConfig.compatibility_flags
    : []
  const missingFlags = templateFlags.filter((flag) => !overlayFlags.includes(flag))
  if (missingFlags.length > 0) {
    problems.push(`compatibility_flags is missing ${missingFlags.map((f) => `"${f}"`).join(', ')}.`)
  }

  const templateCrons = Array.isArray(templateConfig.triggers?.crons)
    ? templateConfig.triggers.crons
    : []
  const overlayCrons = Array.isArray(overlayConfig.triggers?.crons)
    ? overlayConfig.triggers.crons
    : []
  // Only an absent/empty cron schedule is drift — a different one is a
  // documented operator customization (sync preserves it deliberately).
  if (templateCrons.length > 0 && overlayCrons.length === 0) {
    problems.push('triggers.crons is missing — the storage reconciliation sweep will not run.')
  }

  const templateRoutes = Array.isArray(templateConfig.assets?.run_worker_first)
    ? templateConfig.assets.run_worker_first
    : []
  const overlayRoutes = Array.isArray(overlayConfig.assets?.run_worker_first)
    ? overlayConfig.assets.run_worker_first
    : []
  const missingRoutes = templateRoutes.filter((route) => !overlayRoutes.includes(route))
  if (missingRoutes.length > 0) {
    problems.push(
      `assets.run_worker_first is missing ${missingRoutes.map((r) => `"${r}"`).join(', ')} — those routes will serve static assets instead of the Worker.`,
    )
  }

  const templateVars =
    templateConfig.vars && typeof templateConfig.vars === 'object' ? templateConfig.vars : {}
  const overlayVars =
    overlayConfig.vars && typeof overlayConfig.vars === 'object' ? overlayConfig.vars : {}
  const missingVars = Object.keys(templateVars).filter(
    (key) => !Object.prototype.hasOwnProperty.call(overlayVars, key),
  )
  if (missingVars.length > 0) {
    problems.push(`vars is missing template keys: ${missingVars.join(', ')}.`)
  }

  return problems
}
