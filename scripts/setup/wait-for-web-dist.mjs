#!/usr/bin/env node
/**
 * `pnpm dev` runs the vite watch build and `wrangler dev` in parallel, but
 * wrangler validates `assets.directory` (apps/web/dist) at startup — before
 * vite's first build has written it. On a cold checkout that race fails the
 * boot. Wait for the first build output before letting wrangler start.
 */
import { existsSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const distIndex = join(here, '../../apps/web/dist/index.html')
const timeoutMs = 120_000
const start = Date.now()

while (!existsSync(distIndex)) {
  if (Date.now() - start > timeoutMs) {
    process.stderr.write(
      'Timed out waiting for apps/web/dist/index.html — the vite watch build ' +
        'normally produces it within seconds of `pnpm dev` starting.\n',
    )
    process.exit(1)
  }
  await delay(250)
}
