import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const packageDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const repoRoot = path.dirname(packageDir)
const dsh = path.join(repoRoot, 'tools', 'dsh')
const runtimeNode = path.join(os.homedir(), '.local', 'share', 'dsh-runtime', 'node-v24.22.3-linux-x64', 'bin', 'node')

function runDsh(args, { env = {}, cwd = repoRoot } = {}) {
  const merged = { ...process.env, ...env }
  if (!Object.hasOwn(env, 'DSH_ALLOW_PRODUCTION_HOME')) delete merged.DSH_ALLOW_PRODUCTION_HOME
  return spawnSync(dsh, args, { cwd, env: merged, encoding: 'utf8', timeout: 30000 })
}

test('tools/dsh refuses production DSH_HOME after realpath/canonical comparison (L1)', (t) => {
  if (!fs.existsSync(runtimeNode)) return t.skip('pinned DSH runtime is not installed')
  const args = ['--profile', '__t18_missing_profile__', '--dump-config']
  const variants = [
    { env: { DSH_HOME: '/home/industai/.dsh' }, cwd: repoRoot },
    { env: { DSH_HOME: '/home/industai/.dsh/' }, cwd: repoRoot },
    { env: { DSH_HOME: '/home/industai/./.dsh' }, cwd: repoRoot },
    { env: { DSH_HOME: '/home/industai/workspace/../.dsh' }, cwd: repoRoot },
    { env: { DSH_HOME: './.dsh' }, cwd: '/home/industai' },
  ]
  for (const variant of variants) {
    const result = runDsh(args, variant)
    assert.equal(result.status, 2, `${JSON.stringify(variant)} stdout=${result.stdout} stderr=${result.stderr}`)
    assert.match(result.stderr, /refusing production DSH_HOME/)
  }

  // A symlink resolving to the production home must be refused after canonicalization too.
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-dsh-home-link-'))
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }))
  const link = path.join(temp, 'prod-link')
  try {
    fs.symlinkSync('/home/industai/.dsh', link, 'dir')
  } catch (error) {
    if (error?.code === 'EEXIST' || error?.code === 'EPERM' || error?.code === 'ENOSYS') {
      t.skip(`cannot create symlink for the L1 guard test: ${error.code}`)
      return
    }
    throw error
  }
  const symlinked = runDsh(args, { env: { DSH_HOME: link } })
  assert.equal(symlinked.status, 2, symlinked.stderr)
  assert.match(symlinked.stderr, /refusing production DSH_HOME/)

  // --version does not read/write a profile and remains allowed in a shell carrying the production home.
  const version = runDsh(['--version'], { env: { DSH_HOME: '/home/industai/.dsh/' } })
  assert.equal(version.status, 0, version.stderr)
  assert.equal(version.stdout.trim(), '0.3.0-rc.4')

  // A non-production isolated home (with a trailing slash) is not refused.
  const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-dsh-home-ok-'))
  t.after(() => fs.rmSync(isolated, { recursive: true, force: true }))
  const allowed = runDsh(args, { env: { DSH_HOME: `${isolated}/` } })
  assert.notEqual(allowed.status, 2, allowed.stderr)
  assert.doesNotMatch(allowed.stderr, /refusing production DSH_HOME/)
})
