import { parsePositiveInteger } from '@cf-mediashare/shared'
import type { Env } from '../env.js'

/**
 * Parse the deployment's upload byte ceiling. Wrangler vars are strings, and a
 * bare `Number(...)` would turn typos into NaN — making every `size > limit`
 * comparison false and silently disabling the limit. Pre-deploy validation in
 * scripts/setup rejects invalid values; this runtime guard is the second fence
 * for hand-edited or otherwise unexpected environments.
 */
export function maxUploadBytes(env: Pick<Env, 'MAX_UPLOAD_BYTES'>): number {
  const parsed = parsePositiveInteger(env.MAX_UPLOAD_BYTES)
  if (parsed === null) {
    const shown =
      env.MAX_UPLOAD_BYTES === undefined ? 'missing' : JSON.stringify(env.MAX_UPLOAD_BYTES)
    throw new Error(
      `Invalid MAX_UPLOAD_BYTES (${shown}): configure a positive integer byte count as decimal digits`,
    )
  }
  return parsed
}
