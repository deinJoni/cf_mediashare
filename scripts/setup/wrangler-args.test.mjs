import assert from 'node:assert/strict'
import test from 'node:test'
import { absolutizeOutdirArgs, addDeployVersionMessage } from './wrangler-args.mjs'

test('absolutizeOutdirArgs resolves the separate --outdir value from cwd', () => {
  assert.deepEqual(
    absolutizeOutdirArgs(['deploy', '--outdir', 'dist', '--dry-run'], '/repo/apps/worker'),
    ['deploy', '--outdir', '/repo/apps/worker/dist', '--dry-run'],
  )
})

test('absolutizeOutdirArgs resolves --outdir=value and preserves absolute paths', () => {
  assert.deepEqual(absolutizeOutdirArgs(['--outdir=build/out'], '/repo'), [
    '--outdir=/repo/build/out',
  ])
  assert.deepEqual(absolutizeOutdirArgs(['--outdir', '/tmp/out'], '/repo'), [
    '--outdir',
    '/tmp/out',
  ])
})

test('absolutizeOutdirArgs rejects a missing value', () => {
  assert.throws(() => absolutizeOutdirArgs(['--outdir'], '/repo'), /--outdir requires/)
  assert.throws(() => absolutizeOutdirArgs(['--outdir='], '/repo'), /--outdir requires/)
})

test('addDeployVersionMessage labels deploys but not dev commands', () => {
  assert.deepEqual(addDeployVersionMessage(['deploy', '--dry-run'], 'commit abc version 1+x'), [
    'deploy',
    '--dry-run',
    '--message',
    'commit abc version 1+x',
  ])
  assert.deepEqual(addDeployVersionMessage(['dev', '--port', '8787'], 'commit abc version 1+x'), [
    'dev',
    '--port',
    '8787',
  ])
})

test('addDeployVersionMessage preserves an operator-supplied message', () => {
  const args = ['deploy', '--message', 'manual release note']
  assert.deepEqual(addDeployVersionMessage(args, 'commit abc version 1+x'), args)
  const equalsArgs = ['deploy', '--message=manual release note']
  assert.deepEqual(addDeployVersionMessage(equalsArgs, 'commit abc version 1+x'), equalsArgs)
})
