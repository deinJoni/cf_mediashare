import { isAbsolute, resolve } from 'node:path'

/**
 * Wrangler interprets a relative --outdir against the config file location in
 * some versions and the caller cwd in others (and its README/bundle placement
 * has differed across releases). These scripts always want cwd semantics, so
 * canonicalize the flag before handing args to wrangler.
 */
export function absolutizeOutdirArgs(args, cwd) {
  const out = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--outdir') {
      const value = args[i + 1]
      if (!value || value.startsWith('-')) throw new Error('--outdir requires a directory value')
      out.push(arg, isAbsolute(value) ? value : resolve(cwd, value))
      i++
      continue
    }
    if (arg.startsWith('--outdir=')) {
      const value = arg.slice('--outdir='.length)
      if (!value) throw new Error('--outdir requires a directory value')
      out.push(`--outdir=${isAbsolute(value) ? value : resolve(cwd, value)}`)
      continue
    }
    out.push(arg)
  }
  return out
}

/**
 * Label uploaded deploy versions with the same stamp exposed by /api/health.
 * `wrangler versions list` then lets an operator map version ids back to git
 * commits during a rollback instead of relying only on deploy timestamps.
 * Wrangler only accepts --message for deploy/upload-style commands, so the
 * wrapper must not add it to dev or other subcommands.
 */
export function addDeployVersionMessage(args, message) {
  if (args[0] !== 'deploy') return args
  const hasMessage = args.some(
    (arg) => arg === '--message' || arg === '-m' || arg.startsWith('--message='),
  )
  return hasMessage ? args : [...args, '--message', message]
}
