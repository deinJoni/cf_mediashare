#!/usr/bin/env node
/**
 * Run Wrangler with the deployment version/git SHA injected as esbuild defines.
 * Used by dev, the worker dry-run build, and deploy so all three report the
 * same kind of stamp. Invocation shape:
 *
 *   node scripts/setup/wrangler-with-version.mjs <wrangler args...>
 */
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { repoRoot } from './config-utils.mjs'
import { computeDeploymentVersion, wranglerVersionDefineArgs } from './deployment-version.mjs'
import { absolutizeOutdirArgs, addDeployVersionMessage } from './wrangler-args.mjs'

const args = process.argv.slice(2)
if (args.length === 0) {
  process.stderr.write('Usage: node scripts/setup/wrangler-with-version.mjs <wrangler args...>\n')
  process.exit(2)
}

const metadata = computeDeploymentVersion()
process.stdout.write(`› deployment stamp: ${metadata.version} (commit ${metadata.commit})\n`)

const wranglerEntry = resolve(repoRoot, 'node_modules/wrangler/bin/wrangler.js')
// Wrangler caps version messages at 120 characters; keep the full commit first.
const deployMessage = `commit ${metadata.commit} version ${metadata.version}`.slice(0, 120)
const wranglerArgs = addDeployVersionMessage(
  absolutizeOutdirArgs(args, process.cwd()),
  deployMessage,
)
const result = spawnSync(
  process.execPath,
  [wranglerEntry, ...wranglerArgs, ...wranglerVersionDefineArgs(metadata)],
  {
    cwd: process.cwd(),
    env: process.env,
    stdio: 'inherit',
  },
)

if (result.error) {
  process.stderr.write(`Failed to run wrangler: ${result.error.message}\n`)
  process.exit(1)
}
process.exit(result.status ?? 1)
