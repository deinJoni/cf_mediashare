/**
 * Build-time deployment stamp.
 *
 * `wrangler-with-version.mjs` passes these identifiers to Wrangler's esbuild
 * `--define` for dev, dry-run builds, and deploys. The `typeof` guards matter:
 * invoking wrangler directly (or running an editor/typecheck outside a stamped
 * build) leaves the identifiers undefined, and the endpoint must degrade to a
 * harmless development value rather than throwing a ReferenceError.
 */
declare const CF_MEDIASHARE_VERSION: string | undefined
declare const CF_MEDIASHARE_COMMIT: string | undefined

export interface DeploymentVersion {
  version: string
  commit: string
}

function nonEmpty(value: string | undefined, fallback: string): string {
  return value && value.trim() !== '' ? value : fallback
}

/** Read the injected stamp, with safe fallbacks for unstamped local builds. */
export function deploymentVersion(): DeploymentVersion {
  const injectedVersion =
    typeof CF_MEDIASHARE_VERSION === 'string' ? CF_MEDIASHARE_VERSION : undefined
  const injectedCommit = typeof CF_MEDIASHARE_COMMIT === 'string' ? CF_MEDIASHARE_COMMIT : undefined
  return {
    version: nonEmpty(injectedVersion, 'dev'),
    commit: nonEmpty(injectedCommit, 'unknown'),
  }
}
