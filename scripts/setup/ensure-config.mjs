#!/usr/bin/env node
/**
 * Creates the gitignored local wrangler.jsonc overlay from the committed template.
 * Also provides --check-only so CI can prove the template stays depersonalized.
 */
import {
  ensureLocalConfig,
  readConfig,
  templateConfigPath,
  templatePersonalizationProblems,
  validateStaticConfig,
} from './config-utils.mjs'

const checkOnly = process.argv.includes('--check-only')

function die(error) {
  const message = error instanceof Error ? error.message : String(error)
  process.stderr.write(`\n✗ ${message}\n`)
  process.exit(1)
}

if (checkOnly) {
  try {
    const { config } = readConfig(templateConfigPath)
    const staticCheck = validateStaticConfig(config, {
      requireAccess: false,
      requireProvisioned: false,
    })
    const problems = [...staticCheck.errors, ...templatePersonalizationProblems(config)]
    if (problems.length > 0) {
      die(
        [
          'wrangler.template.jsonc must stay a clean OSS template:',
          ...problems.map((problem) => `  - ${problem}`),
        ].join('\n'),
      )
    }
    process.stdout.write('wrangler.template.jsonc is clean (no deployment-specific identifiers)\n')
  } catch (error) {
    die(error)
  }
} else {
  try {
    ensureLocalConfig()
  } catch (error) {
    die(error)
  }
}
