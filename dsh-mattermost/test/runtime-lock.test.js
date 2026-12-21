import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const packageDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const repoRoot = path.dirname(packageDir)
const lockPath = path.join(repoRoot, 'tools', 'runtime.lock.json')
const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'))
const lockSource = path.resolve(repoRoot, lock.npmLock.path)
const lockSha = () => crypto.createHash('sha256').update(fs.readFileSync(lockSource)).digest('hex')

test('committed runtime lock pins Node/DSH versions and key package integrity (L3)', () => {
  assert.equal(lock.schemaVersion, 1)
  assert.equal(lock.node.version, '24.22.3')
  assert.equal(lock.node.platform, 'linux-x64')
  assert.match(lock.node.tarballSha256, /^[0-9a-f]{64}$/)
  assert.equal(lock.runtime.dsh, '0.3.0-rc.4')
  assert.equal(lock.runtime.imBundle, '0.3.0-rc.4')
  assert.equal(lock.npmLock.path, 'tools/dsh-runtime/package-lock.json')
  assert.equal(lockSha(), lock.npmLock.sha256)
  const npmLock = JSON.parse(fs.readFileSync(lockSource, 'utf8'))
  assert.equal(npmLock.packages[''].dependencies['@deepseek-ai/dsh'], '0.3.0-rc.4')
  assert.equal(npmLock.packages[''].dependencies['@deepseek-ai/dsh-im-bundle'], '0.3.0-rc.4')
  const packageJson = JSON.parse(fs.readFileSync(path.join(repoRoot, 'tools', 'dsh-runtime', 'package.json'), 'utf8'))
  assert.deepEqual(packageJson.dependencies, npmLock.packages[''].dependencies)
  for (const [name, expected] of Object.entries(lock.keyPackages)) {
    const entry = npmLock.packages[`node_modules/${name}`]
    assert.ok(entry, `missing lock entry for ${name}`)
    assert.equal(entry.version, expected.version, name)
    assert.equal(entry.integrity, expected.integrity, name)
  }
  assert.equal(lock.keyPackages['@deepseek-ai/dsh'].version, '0.3.0-rc.4')
  assert.equal(lock.keyPackages['@deepseek-ai/dsh-im-bundle'].version, '0.3.0-rc.4')
  assert.equal(lock.keyPackages['@deepseek-ai/cordis'].version, '4.2.1')
  assert.equal(lock.keyPackages['@deepseek-ai/cordis-plugin-im-core'].version, '5.0.2')
})

test('tools/dsh refuses an installed runtime whose lock no longer matches the committed snapshot', (t) => {
  const actualRuntime = path.join(os.homedir(), '.local', 'share', 'dsh-runtime')
  const actualNode = path.join(actualRuntime, 'node-v24.22.3-linux-x64')
  const actualPrefix = path.join(actualRuntime, 'dsh-0.3.0-rc.4')
  if (!fs.existsSync(actualNode) || !fs.existsSync(actualPrefix)) return t.skip('pinned DSH runtime is not installed')
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-runtime-tamper-'))
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }))
  fs.symlinkSync(actualNode, path.join(temp, 'node-v24.22.3-linux-x64'), 'dir')
  const prefix = path.join(temp, 'dsh-0.3.0-rc.4')
  fs.mkdirSync(prefix)
  fs.copyFileSync(path.join(repoRoot, 'tools', 'dsh-runtime', 'package.json'), path.join(prefix, 'package.json'))
  // Tampered copy: valid JSON but different from the committed lock (hash mismatch).
  const tampered = JSON.parse(fs.readFileSync(lockSource, 'utf8'))
  tampered.packages['node_modules/@deepseek-ai/cordis'].version = '0.0.0-tampered'
  fs.writeFileSync(path.join(prefix, 'package-lock.json'), JSON.stringify(tampered))
  fs.symlinkSync(path.join(actualPrefix, 'node_modules'), path.join(prefix, 'node_modules'), 'dir')

  const env = { ...process.env, DSH_RUNTIME_ROOT: temp, DSH_HOME: path.join(temp, 'home') }
  const result = spawnSync(path.join(repoRoot, 'tools', 'dsh'), ['--version'], { env, encoding: 'utf8', timeout: 30000 })
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /runtime check|runtime package-lock\.json differs/)
  assert.doesNotMatch(result.stderr, /^0\.3\.0-rc\.4$/m)
})

test('setup-dsh-runtime rejects environment version overrides instead of drifting from the lock', () => {
  const env = { ...process.env, DSH_CLI_VERSION: '0.3.0-rc.3' }
  const result = spawnSync(path.join(repoRoot, 'tools', 'setup-dsh-runtime.sh'), [], { env, encoding: 'utf8', timeout: 30000 })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /version overrides are disabled/)
})
