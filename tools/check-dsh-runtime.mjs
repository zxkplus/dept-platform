#!/usr/bin/env node
/**
 * Verify the installed official DSH runtime against the committed runtime lock.
 *
 * Checks:
 *   - tools/dsh-runtime/package-lock.json matches the SHA-256 recorded in tools/runtime.lock.json;
 *   - the runtime prefix package.json/package-lock.json came from that lock (`npm ci`);
 *   - Node matches the locked version/platform;
 *   - top-level and key transitive @deepseek-ai/* packages match the locked versions + integrity.
 *
 * Used by tools/setup-dsh-runtime.sh (after install / for idempotence) and tools/dsh (before every
 * launch).  Exit 0 on a consistent runtime, 1 with a diagnostic list otherwise.
 *
 * IMPORTANT (A4): this checker must run with the PINNED runtime Node v24.22.3.  Running it with
 * the system Node (e.g. v22) fails the Node version check by design.  `tools/dsh` and
 * `tools/setup-dsh-runtime.sh` invoke it with the pinned Node automatically.
 *
 * Usage:
 *   "$HOME/.local/share/dsh-runtime/node-v24.22.3-linux-x64/bin/node" tools/check-dsh-runtime.mjs
 *   tools/dsh --version            # runs the same check with the pinned Node before the CLI
 *   "$HOME/.local/share/dsh-runtime/node-v24.22.3-linux-x64/bin/node" tools/check-dsh-runtime.mjs --root /opt/dsh-runtime --quiet
 *   "$HOME/.local/share/dsh-runtime/node-v24.22.3-linux-x64/bin/node" tools/check-dsh-runtime.mjs --lock tools/runtime.lock.json
 *   node tools/check-dsh-runtime.mjs   # only when PATH `node` is exactly v24.22.3
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(scriptDir, '..')

function flag(name, fallback) {
  const index = process.argv.indexOf(`--${name}`)
  if (index >= 0 && process.argv[index + 1]) return process.argv[index + 1]
  return fallback
}
const quiet = process.argv.includes('--quiet')
const lockPath = path.resolve(flag('lock', path.join(repoRoot, 'tools/runtime.lock.json')))
const runtimeRoot = path.resolve(flag('root', process.env.DSH_RUNTIME_ROOT || path.join(os.homedir(), '.local', 'share', 'dsh-runtime')))

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}
function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

const problems = []
let lock
try {
  lock = readJson(lockPath)
} catch (error) {
  console.error(`runtime check: cannot read runtime lock ${lockPath}: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}

if (lock.schemaVersion !== 1) problems.push(`runtime lock schemaVersion must be 1 (found ${lock.schemaVersion})`)
const nodeVersion = String(lock.node?.version ?? '')
const platform = String(lock.node?.platform ?? '')
const expectedPlatform = `linux-${process.arch === 'arm64' ? 'arm64' : 'x64'}`
if (platform !== expectedPlatform) problems.push(`node platform: expected ${expectedPlatform}, lock has ${platform}`)
if (process.version.replace(/^v/, '') !== nodeVersion) {
  problems.push(`node: expected v${nodeVersion}, running ${process.version}`)
}

const lockRel = String(lock.npmLock?.path ?? '')
const lockSource = path.resolve(repoRoot, lockRel)
if (!lockRel || !fs.existsSync(lockSource)) {
  problems.push(`npm lock missing: ${lockRel || '(not specified)'}`)
} else if (sha256(lockSource) !== lock.npmLock.sha256) {
  problems.push(`npm lock SHA-256 mismatch for ${lockRel}: expected ${lock.npmLock.sha256}, got ${sha256(lockSource)}`)
}

const dshVersion = String(lock.runtime?.dsh ?? '')
const imBundleVersion = String(lock.runtime?.imBundle ?? '')
const prefix = path.join(runtimeRoot, `dsh-${dshVersion}`)
const sourceModules = path.join(prefix, 'node_modules')
const prefixLockPath = path.join(prefix, 'package-lock.json')
const prefixPackageJsonPath = path.join(prefix, 'package.json')

if (!fs.existsSync(prefixPackageJsonPath)) {
  problems.push(`runtime package.json missing at ${prefixPackageJsonPath}`)
} else if (fs.existsSync(lockSource)) {
  const expected = readJson(lockSource)
  const actual = readJson(prefixPackageJsonPath)
  const expectedDependencies = expected.packages?.['']?.dependencies ?? expected.dependencies ?? {}
  if (JSON.stringify(actual.dependencies ?? {}) !== JSON.stringify(expectedDependencies)) {
    problems.push(`runtime package.json dependencies differ from ${lockRel}`)
  }
}
if (!fs.existsSync(prefixLockPath)) {
  problems.push(`runtime package-lock.json missing at ${prefixLockPath}`)
} else if (fs.existsSync(lockSource)) {
  const sourceSha = sha256(lockSource)
  const prefixSha = sha256(prefixLockPath)
  if (prefixSha !== sourceSha) {
    problems.push(`runtime package-lock.json differs from the committed ${lockRel} (npm ci was not used or lock changed)`)
  }
}

let prefixLock
if (fs.existsSync(prefixLockPath)) {
  try {
    prefixLock = readJson(prefixLockPath)
  } catch (error) {
    problems.push(`runtime package-lock.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
}

for (const [name, expected] of Object.entries(lock.keyPackages ?? {})) {
  let installedVersion
  try {
    installedVersion = readJson(path.join(sourceModules, name, 'package.json')).version
  } catch {
    installedVersion = undefined
  }
  if (installedVersion !== expected.version) {
    problems.push(`installed ${name}: expected ${expected.version}, found ${installedVersion ?? '(missing)'}`)
  }
  const locked = prefixLock?.packages?.[`node_modules/${name}`]
  if (!locked) {
    problems.push(`runtime package-lock entry missing for ${name}`)
  } else {
    if (locked.version !== expected.version) {
      problems.push(`runtime lock entry ${name}: expected ${expected.version}, found ${locked.version}`)
    }
    if (locked.integrity !== expected.integrity) {
      problems.push(`runtime lock integrity mismatch for ${name}`)
    }
  }
}

if (dshVersion !== imBundleVersion) {
  problems.push(`runtime lock dsh ${dshVersion} and im-bundle ${imBundleVersion} must match in this PoC`)
}

if (problems.length > 0) {
  console.error(`runtime check: ${runtimeRoot} does not match ${lockPath}`)
  for (const problem of problems) console.error(`  - ${problem}`)
  if (process.version.replace(/^v/, '') !== nodeVersion) {
    const pinnedNode = path.join(runtimeRoot, `node-v${nodeVersion}-linux-${process.arch === 'arm64' ? 'arm64' : 'x64'}`, 'bin', 'node')
    console.error(`runtime check: run this checker with the pinned runtime Node v${nodeVersion}: ${pinnedNode}`)
  }
  console.error('runtime check: reinstall with tools/setup-dsh-runtime.sh --force (versions are pinned by the lock)')
  process.exit(1)
}
if (!quiet) {
  console.log(`runtime check: ok — Node v${nodeVersion}, DSH ${dshVersion}, ${Object.keys(lock.keyPackages ?? {}).length} key packages match tools/runtime.lock.json`)
  console.log(`runtime check: npm lock ${lockRel} sha256=${lock.npmLock.sha256}`)
}
