/**
 * Compute the build-time deployment stamp injected into the Worker bundle.
 * Kept dependency-free and injectable so the git/package parsing behavior is
 * covered by plain node:test units.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { repoRoot } from './config-utils.mjs'

const FULL_GIT_SHA_RE = /^[0-9a-f]{40}$/i

export function formatDeploymentVersion(packageVersion, commit, dirty = false) {
  const base =
    typeof packageVersion === 'string' && packageVersion.trim() !== '' ? packageVersion : '0.0.0'
  if (typeof commit !== 'string' || !FULL_GIT_SHA_RE.test(commit)) return `${base}+unknown`
  const short = commit.slice(0, 7).toLowerCase()
  return `${base}+${short}${dirty ? '.dirty' : ''}`
}

function gitOutput(args, root, execFile) {
  try {
    const output = execFile('git', args, {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    return String(output).trim()
  } catch {
    return null
  }
}

function packageVersionFrom(root, readFile) {
  try {
    const parsed = JSON.parse(readFile(join(root, 'package.json'), 'utf8'))
    return typeof parsed.version === 'string' && parsed.version.trim() !== ''
      ? parsed.version
      : '0.0.0'
  } catch {
    return '0.0.0'
  }
}

/**
 * Returns `{ version, commit, shortCommit, packageVersion, dirty }`.
 *
 * - `version` is semver build metadata: `<package version>+<short sha>` (with
 *   `.dirty` appended when the checkout has uncommitted/untracked changes).
 * - `commit` is the full 40-character SHA, or `unknown` outside git.
 * - git failures never throw: source archives and tiny CI containers may not
 *   have `.git` or even the git binary, and a deploy stamp must degrade rather
 *   than block the build.
 */
export function computeDeploymentVersion({
  root = repoRoot,
  execFile = execFileSync,
  readFile = readFileSync,
} = {}) {
  const packageVersion = packageVersionFrom(root, readFile)
  const head = gitOutput(['rev-parse', 'HEAD'], root, execFile)
  const commit = head && FULL_GIT_SHA_RE.test(head) ? head.toLowerCase() : null

  let dirty = null
  if (commit) {
    const status = gitOutput(['status', '--porcelain'], root, execFile)
    dirty = status === null ? null : status.length > 0
  }

  return {
    version: formatDeploymentVersion(packageVersion, commit, dirty === true),
    commit: commit ?? 'unknown',
    shortCommit: commit ? commit.slice(0, 7) : 'unknown',
    packageVersion,
    dirty,
  }
}

/** Wrangler `--define` arguments. Values are JSON string literals for esbuild. */
export function wranglerVersionDefineArgs(metadata) {
  return [
    '--define',
    `CF_MEDIASHARE_VERSION:${JSON.stringify(metadata.version)}`,
    '--define',
    `CF_MEDIASHARE_COMMIT:${JSON.stringify(metadata.commit)}`,
  ]
}
