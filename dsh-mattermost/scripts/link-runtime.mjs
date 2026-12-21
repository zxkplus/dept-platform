#!/usr/bin/env node
/**
 * Rebuild the local `node_modules` symlink for the PoC from a mounted DSH 0.3.0-rc.2 desktop AppImage.
 *
 * The package imports the DSH runtime packages (@deepseek-ai/*) rather than vendoring them. This script
 * extracts `node_modules` from `resources/app.asar` (following regular file entries) and overlays
 * `resources/app.asar.unpacked/node_modules` (files that the real asar runtime reads from disk, e.g. fflate),
 * then points `dsh-mattermost/node_modules` at the extracted tree.
 *
 * Usage:
 *   node scripts/link-runtime.mjs --appdir /tmp/.mount_DSH-NEpCoMOg --out /tmp/dsh-runtime
 *   # defaults: --appdir $DSH030_APPDIR or /tmp/.mount_DSH-NEpCoMOg, --out /tmp/dsh-runtime
 *
 * The AppImage mount path changes between launches; pass the current mount point or set DSH030_APPDIR.
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function flag(name, fallback) {
  const index = process.argv.indexOf(`--${name}`)
  if (index >= 0 && process.argv[index + 1]) return process.argv[index + 1]
  return fallback
}

const appdir = flag('appdir', process.env.DSH030_APPDIR || '/tmp/.mount_DSH-NEpCoMOg')
const out = path.resolve(flag('out', '/tmp/dsh-runtime'))
const asar = path.join(appdir, 'resources', 'app.asar')
const unpacked = path.join(appdir, 'resources', 'app.asar.unpacked', 'node_modules')
const destModules = path.join(out, 'node_modules')
const linkPath = path.join(packageRoot, 'node_modules')

if (!fs.existsSync(asar)) {
  console.error(`link-runtime: app.asar not found at ${asar}; pass --appdir or set DSH030_APPDIR`)
  process.exit(1)
}

fs.mkdirSync(destModules, { recursive: true })
const fd = fs.openSync(asar, 'r')
try {
  const head = Buffer.alloc(16)
  fs.readSync(fd, head, 0, 16, 0)
  const headerPickleSize = head.readUInt32LE(4)
  const jsonLength = head.readUInt32LE(12)
  const headerBuf = Buffer.alloc(jsonLength)
  fs.readSync(fd, headerBuf, 0, jsonLength, 16)
  const header = JSON.parse(headerBuf.toString('utf8'))
  const base = 8 + headerPickleSize
  let files = 0
  let bytes = 0

  const extract = (node, dest) => {
    for (const [name, entry] of Object.entries(node.files ?? {})) {
      const target = path.join(dest, name)
      if (entry.files) {
        fs.mkdirSync(target, { recursive: true })
        extract(entry, target)
        continue
      }
      if (entry.offset === undefined || entry.unpacked) continue
      fs.mkdirSync(path.dirname(target), { recursive: true })
      const data = Buffer.alloc(entry.size)
      fs.readSync(fd, data, 0, entry.size, base + Number(entry.offset))
      fs.writeFileSync(target, data)
      files++
      bytes += entry.size
    }
  }

  if (!header.files?.node_modules) {
    console.error('link-runtime: app.asar has no node_modules tree')
    process.exit(1)
  }
  extract(header.files.node_modules, destModules)
  console.log(`link-runtime: extracted ${files} files (${(bytes / 1024 / 1024).toFixed(1)} MiB) from ${asar}`)
} finally {
  fs.closeSync(fd)
}

if (fs.existsSync(unpacked)) {
  fs.cpSync(unpacked, destModules, { recursive: true, force: true })
  console.log(`link-runtime: overlaid unpacked node_modules from ${unpacked}`)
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
fs.symlinkSync(destModules, linkPath, 'dir')
console.log(`link-runtime: ${linkPath} -> ${destModules}`)
