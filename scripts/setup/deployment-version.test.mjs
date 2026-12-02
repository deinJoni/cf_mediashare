import assert from 'node:assert/strict'
import test from 'node:test'
import {
  computeDeploymentVersion,
  formatDeploymentVersion,
  wranglerVersionDefineArgs,
} from './deployment-version.mjs'

const COMMIT = '94b891a'.padEnd(40, 'a')

function packageReadFile(version = '1.2.3') {
  return () => JSON.stringify({ version })
}

test('formatDeploymentVersion uses package version and short commit', () => {
  assert.equal(formatDeploymentVersion('1.2.3', COMMIT, false), '1.2.3+94b891a')
})

test('formatDeploymentVersion marks dirty worktrees explicitly', () => {
  assert.equal(formatDeploymentVersion('1.2.3', COMMIT, true), '1.2.3+94b891a.dirty')
})

test('formatDeploymentVersion falls back instead of throwing without git', () => {
  assert.equal(formatDeploymentVersion('1.2.3', null, false), '1.2.3+unknown')
  assert.equal(formatDeploymentVersion('', COMMIT, false), '0.0.0+94b891a')
})

test('computeDeploymentVersion reads package and clean git state', () => {
  const calls = []
  const metadata = computeDeploymentVersion({
    root: '/fixture',
    readFile: packageReadFile(),
    execFile: (file, args) => {
      calls.push([file, ...args])
      if (args[0] === 'rev-parse') return `${COMMIT}\n`
      if (args[0] === 'status') return ''
      throw new Error(`unexpected git command ${args.join(' ')}`)
    },
  })

  assert.equal(metadata.version, '1.2.3+94b891a')
  assert.equal(metadata.commit, COMMIT)
  assert.equal(metadata.shortCommit, '94b891a')
  assert.equal(metadata.dirty, false)
  assert.deepEqual(calls, [
    ['git', 'rev-parse', 'HEAD'],
    ['git', 'status', '--porcelain'],
  ])
})

test('computeDeploymentVersion treats any porcelain output as dirty', () => {
  const metadata = computeDeploymentVersion({
    root: '/fixture',
    readFile: packageReadFile(),
    execFile: (_file, args) => (args[0] === 'rev-parse' ? COMMIT : ' M DEPLOY.md\n'),
  })
  assert.equal(metadata.version, '1.2.3+94b891a.dirty')
  assert.equal(metadata.dirty, true)
})

test('computeDeploymentVersion degrades when git executable or repository is absent', () => {
  const metadata = computeDeploymentVersion({
    root: '/fixture',
    readFile: packageReadFile('2.0.0'),
    execFile: () => {
      throw new Error('git not found')
    },
  })
  assert.equal(metadata.version, '2.0.0+unknown')
  assert.equal(metadata.commit, 'unknown')
  assert.equal(metadata.shortCommit, 'unknown')
  assert.equal(metadata.dirty, null)
})

test('wrangler define args encode values as JSON string literals', () => {
  assert.deepEqual(wranglerVersionDefineArgs({ version: '1.2.3+abc1234', commit: COMMIT }), [
    '--define',
    'CF_MEDIASHARE_VERSION:"1.2.3+abc1234"',
    '--define',
    `CF_MEDIASHARE_COMMIT:"${COMMIT}"`,
  ])
})
