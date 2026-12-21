#!/usr/bin/env node
/**
 * Point `dsh-mattermost/node_modules` at the pinned official DSH 0.3.0-rc.4 runtime.
 *
 * The PoC imports the @deepseek-ai/* packages instead of vendoring them. They are installed once
 * by the repository's `tools/setup-dsh-runtime.sh` (Node 24.22.3 + @deepseek-ai/dsh@0.3.0-rc.4
 * + @deepseek-ai/dsh-im-bundle@0.3.0-rc.4) under `$DSH_RUNTIME_ROOT`
 * (default `~/.local/share/dsh-runtime`). This script validates those versions and creates the
 * `dsh-mattermost/node_modules` symlink. It no longer extracts the desktop app.asar: the desktop
 * wrapper (tools/dsh030) is kept only as historical PoC evidence.
 *
 * Usage:
 *   node scripts/link-runtime.mjs
 *   node scripts/link-runtime.mjs --runtime-root /opt/dsh-runtime
 *   DSH_RUNTIME_ROOT=/opt/dsh-runtime npm run runtime:link
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DSH_VERSION = '0.3.0-rc.4'

function flag(name, fallback) {
  const index = process.argv.indexOf(`--${name}`)
  if (index >= 0 && process.argv[index + 1]) return process.argv[index + 1]
  return fallback
}

const runtimeRoot = path.resolve(
  flag('runtime-root', process.env.DSH_RUNTIME_ROOT || path.join(os.homedir(), '.local', 'share', 'dsh-runtime')),
)
const runtimeDir = path.join(runtimeRoot, `dsh-${DSH_VERSION}`)
const sourceModules = path.join(runtimeDir, 'node_modules')
const linkPath = path.join(packageRoot, 'node_modules')

const REQUIRED = {
  '@deepseek-ai/cordis': '4.2.1',
  '@deepseek-ai/cordis-plugin-http': '1.6.2',
  '@deepseek-ai/cordis-plugin-im-core': '5.0.2',
  '@deepseek-ai/cordis-plugin-im-markdown': '4.0.2',
  '@deepseek-ai/satori-element': '4.0.2',
  '@deepseek-ai/schemastery': '3.20.1',
  '@deepseek-ai/dsh-im': DSH_VERSION,
  '@deepseek-ai/dsh-im-connector': DSH_VERSION,
  '@deepseek-ai/dsh-tools': DSH_VERSION,
}

function readVersion(pkg) {
  try {
    return JSON.parse(fs.readFileSync(path.join(sourceModules, pkg, 'package.json'), 'utf8')).version
  } catch {
    return undefined
  }
}

if (!fs.existsSync(sourceModules)) {
  console.error(`link-runtime: official runtime not found at ${sourceModules}`)
  console.error('link-runtime: run tools/setup-dsh-runtime.sh (or pass --runtime-root / set DSH_RUNTIME_ROOT)')
  process.exit(1)
}

const problems = []
for (const [pkg, expected] of Object.entries(REQUIRED)) {
  const actual = readVersion(pkg)
  if (actual !== expected) problems.push(`  ${pkg}: expected ${expected}, found ${actual ?? '(missing)'}`)
}
if (problems.length > 0) {
  console.error(`link-runtime: runtime at ${runtimeDir} does not match the pinned DSH ${DSH_VERSION} dependency set:`)
  console.error(problems.join('\n'))
  console.error('link-runtime: reinstall with tools/setup-dsh-runtime.sh --force')
  process.exit(1)
}

let current
try {
  current = fs.lstatSync(linkPath)
} catch {
  current = undefined
}
if (current && !current.isSymbolicLink()) {
  console.error(`link-runtime: ${linkPath} exists and is not a symlink; refusing to replace it`)
  process.exit(1)
}
if (current) fs.unlinkSync(linkPath)
fs.symlinkSync(sourceModules, linkPath, 'dir')
console.log(`link-runtime: ${linkPath} -> ${sourceModules}`)
console.log(`link-runtime: DSH ${DSH_VERSION} (Node 24.22.3 runtime, official npm packages)`)
