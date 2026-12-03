#!/usr/bin/env node
/**
 * Sync the gitignored wrangler.jsonc operator overlay with the current
 * committed template.
 *
 * The overlay is created once from wrangler.template.jsonc, but the template
 * keeps evolving upstream (new routes, cron triggers, vars, comments). Because
 * the overlay is gitignored, `git pull` never updates it — deployments silently
 * drift and miss upstream operations-critical structure. This command rebuilds
 * the overlay from the current template while carrying deployment-specific
 * values (database id, account id, Access values, customizations) forward.
 *
 *   pnpm config:sync            # rewrite wrangler.jsonc, timestamped backup first
 *   pnpm config:sync --dry-run  # preview what would change, write nothing
 *
 * Overlay vars the template no longer knows are dropped (they are usually dead
 * config from an older template generation); they are listed in the output and
 * recoverable from the backup. After syncing, re-check with:
 *
 *   pnpm validate:config --offline
 */
import { copyFileSync, existsSync } from 'node:fs'
import {
  ensureLocalConfig,
  localConfigPath,
  parseJsonc,
  readConfig,
  syncOverlayConfig,
  templateConfigPath,
  validateStaticConfig,
  writeConfig,
} from './config-utils.mjs'

const args = process.argv.slice(2)
const dryRun = args.includes('--dry-run')

if (args.includes('--help') || args.includes('-h')) {
  process.stdout.write(
    [
      'Sync the gitignored wrangler.jsonc overlay with the current template,',
      'carrying deployment-specific values forward.',
      '',
      'Options:',
      '  --dry-run  Preview what would change without writing anything',
      '',
    ].join('\n'),
  )
  process.exit(0)
}

const unknown = args.filter((arg) => arg !== '--dry-run')
if (unknown.length > 0) {
  process.stderr.write(`Unknown argument(s): ${unknown.join(', ')} — try --help\n`)
  process.exit(2)
}

function log(msg) {
  process.stdout.write(`\n› ${msg}\n`)
}

function die(msg, detail) {
  process.stderr.write(`\n✗ ${msg}\n${detail ? detail + '\n' : ''}`)
  process.exit(1)
}

function backupPathFor(now = new Date()) {
  const stamp = now.toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19)
  return `${localConfigPath}.backup-${stamp}`
}

try {
  ensureLocalConfig({ log: false })
} catch (error) {
  die(error instanceof Error ? error.message : String(error))
}

if (!existsSync(localConfigPath)) {
  die('wrangler.jsonc does not exist and could not be created from the template.')
}

let template
let overlay
try {
  template = readConfig(templateConfigPath)
  overlay = readConfig(localConfigPath)
} catch (error) {
  die(error instanceof Error ? error.message : String(error))
}

const result = syncOverlayConfig(template.raw, overlay.raw)

if (result.errors.length > 0) {
  die(
    'Some operator values could not be carried forward; nothing was written.',
    result.errors.map((error) => `  - ${error}`).join('\n'),
  )
}

if (!result.changed) {
  process.stdout.write('wrangler.jsonc already matches the current template — nothing to do.\n')
  process.exit(0)
}

log(dryRun ? 'Preview (dry run — nothing written)' : 'Syncing wrangler.jsonc with the template')

if (result.preserved.length > 0) {
  process.stdout.write(
    `  carried forward:\n${result.preserved.map((entry) => `    ✓ ${entry}`).join('\n')}\n`,
  )
}
if (result.dropped.length > 0) {
  process.stdout.write(
    '  dropped overlay vars unknown to the template (usually dead config;\n' +
      '  re-add deliberately customized fork vars after syncing):\n' +
      `${result.dropped.map((key) => `    - vars.${key}`).join('\n')}\n`,
  )
}
if (result.droppedStructural.length > 0) {
  process.stdout.write(
    '  dropped top-level keys unknown to the template — if these are deliberate\n' +
      '  fork customizations, re-apply them from the backup after syncing:\n' +
      `${result.droppedStructural.map((key) => `    - ${key}`).join('\n')}\n`,
  )
}

// Sanity: the merged result must pass the same static validation deploy uses
// (bootstrap mode — Access may still be incomplete, ids may be unprovisioned).
const mergedCheck = validateStaticConfig(parseJsonc(result.raw, 'merged wrangler.jsonc'), {
  requireAccess: false,
  requireProvisioned: false,
})
if (mergedCheck.errors.length > 0) {
  die(
    'The merged overlay failed validation; nothing was written. Please report this as a template bug.',
    mergedCheck.errors.map((error) => `  - ${error}`).join('\n'),
  )
}

if (dryRun) {
  process.stdout.write('\n  run `pnpm config:sync` without --dry-run to apply.\n')
  process.exit(0)
}

const backup = backupPathFor()
copyFileSync(localConfigPath, backup)
writeConfig(localConfigPath, result.raw)
process.stdout.write(`  backup of the previous overlay: ${backup}\n`)
process.stdout.write('  wrangler.jsonc updated\n')
process.stdout.write('\nNext: pnpm validate:config --offline\n')
