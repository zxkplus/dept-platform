/**
 * Resource upload stage of the Mattermost adapter.
 *
 * The mode turns every `img` / `file` / `audio` / `video` into a `ResourceRef`; core's prepare stage calls
 * {@link uploadResource} once per distinct resource. This stage is the adapter's second line of defence for
 * outbound media:
 *
 * - only `file:`, `data:` and `base64:` sources are accepted — `http(s):` and `satori:` sources are refused;
 * - actual bytes are checked against `config.maxUploadBytes`;
 * - the bytes go to `POST /api/v4/files` with `channel_id = scope` (the target chat), and only the first
 *   returned `file_infos[0].id` is used;
 * - the key has no expiry, so core's LRU cache may reuse it (a `file:` source is re-uploaded by core on every
 *   publication because its content can change).
 *
 * Source bytes are read by the adapter itself (`fs` for `file:`, inline decoding for `data:`/`base64:`)
 * instead of `PrepareContext.fetch`. Reason (F1 regression, DSH 0.3.0-rc.2): core's resource fetcher calls
 * `ctx.http.get(src, …)`, and `cordis-plugin-http` passes the lower-case method `'get'` into the
 * `http/fetch` hooks, whose `file:` / `data:` handlers require exactly `init.method === 'GET'` and answer
 * 405 "Method Not Allowed". Bypassing `ctx.fetch` keeps uploads working without touching the running DSH
 * installation (app.asar). The outbound media guard in `router.js` still restricts `file:` paths to
 * `outboxDir`.
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { PlatformError } from '@deepseek-ai/cordis-plugin-im-core'

const ALLOWED_PROTOCOLS = new Set(['file:', 'data:', 'base64:'])
const DATA_URL = /^data:([^,]*),([\s\S]*)$/
const BASE64_SRC = /^base64:(?:\/\/)?([\s\S]*)$/

const EXT_BY_MIME = Object.assign(Object.create(null), {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
  'text/plain': 'txt',
  'text/markdown': 'md',
  'text/csv': 'csv',
  'text/html': 'html',
  'application/pdf': 'pdf',
  'application/json': 'json',
  'application/zip': 'zip',
  'audio/mpeg': 'mp3',
  'audio/ogg': 'ogg',
  'video/mp4': 'mp4',
})

const MIME_BY_EXT = Object.assign(Object.create(null), {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  txt: 'text/plain',
  md: 'text/markdown',
  markdown: 'text/markdown',
  csv: 'text/csv',
  html: 'text/html',
  htm: 'text/html',
  json: 'application/json',
  pdf: 'application/pdf',
  zip: 'application/zip',
  mp3: 'audio/mpeg',
  ogg: 'audio/ogg',
  wav: 'audio/wav',
  mp4: 'video/mp4',
  webm: 'video/webm',
})

/** Protocol of a resource source, or `undefined` for an unparseable src. */
export function protocolOf(src) {
  try {
    return new URL(src).protocol
  } catch {
    return undefined
  }
}

/** Whether this adapter may read a resource source for upload. */
export function isAllowedUploadSource(src) {
  const protocol = protocolOf(src)
  return protocol !== undefined && ALLOWED_PROTOCOLS.has(protocol)
}

/** Strip directory parts and control characters; keep a printable base name. */
export function sanitizeFilename(value, fallback) {
  const base = String(value ?? '').replace(/\\/g, '/').split('/').pop() ?? ''
  const cleaned = base.replace(/[\u0000-\u001f\u007f]/g, '').trim()
  return (cleaned || fallback).slice(0, 180)
}

/** MIME type inferred from a file name, or `undefined`. */
export function mimeFromName(name) {
  const dot = String(name ?? '').lastIndexOf('.')
  if (dot < 0 || dot === name.length - 1) return undefined
  return MIME_BY_EXT[name.slice(dot + 1).toLowerCase()]
}

/** A name hint from the src itself, when it has one. */
function nameFromSrc(src) {
  const protocol = protocolOf(src)
  if (protocol === 'file:') {
    try {
      return path.basename(fileURLToPath(new URL(src)))
    } catch {
      return undefined
    }
  }
  return undefined
}

/** Default file name for a resource without a name hint. */
function fallbackName(kind, mime) {
  const ext = EXT_BY_MIME[mime] ?? 'bin'
  return `mattermost-${kind || 'file'}.${ext}`
}

/** Normalize a MIME hint. */
function normalizeMime(value) {
  return String(value ?? '').split(';')[0].trim().toLowerCase()
}

/** Whether `target` (a realpath) lies strictly inside `root` (a realpath). */
function isInsideDirectory(root, target) {
  const rel = path.relative(root, target)
  return rel.length > 0 && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

/** Whether one decoded source is over the configured limit. */
function checkSize(size, maxBytes) {
  if (size > maxBytes) {
    throw new PlatformError('limit', `resource is ${size} bytes, over the ${maxBytes}-byte upload limit`, { published: 'no' })
  }
}

/**
 * Read the bytes of one allowed resource source without `ctx.fetch`.
 *
 * `file:` is read with `fs.promises` (stat first so an oversized file is refused before reading; the signal
 * aborts `readFile`); `data:` and `base64:` are decoded inline.
 *
 * @param {string} src - resource URL (`file:`, `data:` or `base64:`).
 * @param {AbortSignal | undefined} signal - prepare cancellation.
 * @param {number} maxBytes - maximum accepted decoded size.
 * @param {string} outboxDir - the only directory local `file:` resources may come from (realpath-checked).
 * @returns {Promise<{ data: Uint8Array, mime?: string, name?: string }>}
 */
export async function readResourceSource(src, signal, maxBytes, outboxDir) {
  signal?.throwIfAborted()
  const protocol = protocolOf(src)
  if (protocol === 'file:') {
    let filePath
    try {
      filePath = fileURLToPath(new URL(src))
    } catch {
      throw new PlatformError('invalid', 'upload file URL is malformed', { published: 'no' })
    }
    if (typeof outboxDir !== 'string' || !outboxDir.trim()) {
      throw new PlatformError('permission', 'upload file is not allowed: no outbox directory is configured', { published: 'no' })
    }
    let outboxReal
    try {
      outboxReal = await fs.promises.realpath(path.resolve(outboxDir))
    } catch {
      throw new PlatformError('permission', 'upload file is not allowed: the configured outbox directory is unavailable', { published: 'no' })
    }
    let realPath
    try {
      realPath = await fs.promises.realpath(filePath)
    } catch (error) {
      if (error && typeof error === 'object' && error.code === 'ENOENT') {
        throw new PlatformError('not-found', `upload file not found: ${path.basename(filePath) || filePath}`, { published: 'no' })
      }
      throw new PlatformError('invalid', `cannot resolve upload file: ${error instanceof Error ? error.message : String(error)}`, { published: 'no' })
    }
    if (!isInsideDirectory(outboxReal, realPath)) {
      throw new PlatformError('permission', 'upload file is outside the configured outbox', { published: 'no' })
    }
    let stat
    try {
      stat = await fs.promises.stat(realPath)
    } catch (error) {
      if (error && typeof error === 'object' && error.code === 'ENOENT') {
        throw new PlatformError('not-found', `upload file not found: ${path.basename(filePath) || filePath}`, { published: 'no' })
      }
      throw new PlatformError('invalid', `cannot inspect upload file: ${error instanceof Error ? error.message : String(error)}`, { published: 'no' })
    }
    if (!stat.isFile()) {
      throw new PlatformError('invalid', 'upload path is not a regular file', { published: 'no' })
    }
    checkSize(stat.size, maxBytes)
    let raw
    try {
      raw = await fs.promises.readFile(realPath, signal === undefined ? undefined : { signal })
    } catch (error) {
      if (signal?.aborted) throw signal.reason ?? error
      throw new PlatformError('invalid', `cannot read upload file: ${error instanceof Error ? error.message : String(error)}`, { published: 'no' })
    }
    checkSize(raw.byteLength, maxBytes)
    const name = path.basename(filePath)
    return {
      data: new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength),
      mime: mimeFromName(name),
      name,
    }
  }
  if (protocol === 'data:') {
    const match = DATA_URL.exec(src)
    if (!match) throw new PlatformError('invalid', 'inline data URL is malformed', { published: 'no' })
    const meta = match[1]
    const payload = match[2]
    const isBase64 = /;base64$/i.test(meta)
    const mime = normalizeMime(meta.slice(0, isBase64 ? meta.length - ';base64'.length : meta.length)) || undefined
    let bytes
    try {
      if (isBase64) {
        const buffer = Buffer.from(payload, 'base64')
        bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
      } else {
        bytes = new TextEncoder().encode(decodeURIComponent(payload))
      }
    } catch {
      throw new PlatformError('invalid', 'inline data URL could not be decoded', { published: 'no' })
    }
    checkSize(bytes.byteLength, maxBytes)
    return { data: bytes, ...mime ? { mime } : {} }
  }
  if (protocol === 'base64:') {
    const match = BASE64_SRC.exec(src)
    if (!match) throw new PlatformError('invalid', 'base64 resource URL is malformed', { published: 'no' })
    const buffer = Buffer.from(match[1], 'base64')
    const bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
    checkSize(bytes.byteLength, maxBytes)
    return { data: bytes }
  }
  throw new PlatformError('permission', `refusing to upload resource from disallowed source "${String(src).slice(0, 120)}"`, {
    published: 'no',
  })
}

/**
 * Upload one resource and return its Mattermost file id.
 * @param {object} bot - MattermostBot (api, config, classify).
 * @param {import('@deepseek-ai/cordis-plugin-im-core').ResourceRef} ref - the resource to upload.
 * @param {string} scope - channel id (`target.chat.id`).
 * @param {import('@deepseek-ai/cordis-plugin-im-core').PrepareContext} ctx - prepare context (only `signal` is used).
 */
export async function uploadResource(bot, ref, scope, ctx) {
  try {
    ctx.signal.throwIfAborted()
    if (!isAllowedUploadSource(ref.src)) {
      throw new PlatformError('permission', `${bot.id}: refusing to upload resource from disallowed source "${String(ref.src).slice(0, 120)}"`, {
        published: 'no',
      })
    }
    if (!scope) {
      throw new PlatformError('invalid', `${bot.id}: upload requires a target channel`, { published: 'no' })
    }
    const fetched = await readResourceSource(ref.src, ctx.signal, bot.config.maxUploadBytes, bot.config.outboxDir)
    ctx.signal.throwIfAborted()
    const data = fetched.data
    if (!data || data.byteLength === 0) {
      throw new PlatformError('invalid', `${bot.id}: refusing to upload empty resource`, { published: 'no' })
    }
    const hintName = ref.meta?.name ?? fetched.name ?? nameFromSrc(ref.src) ?? ''
    let filename = sanitizeFilename(hintName, '')
    let mime = normalizeMime(ref.meta?.mime ?? fetched.mime ?? mimeFromName(filename))
    if (!filename) filename = sanitizeFilename(fallbackName(ref.kind, mime), 'file')
    if (!mime) mime = mimeFromName(filename) ?? ''
    if (!mime) mime = 'application/octet-stream'
    const info = await bot.api.uploadFile({
      channelId: scope,
      data,
      filename,
      mimeType: mime,
      signal: ctx.signal,
    })
    return {
      key: info.id,
      extra: { name: info.name ?? filename, mime: info.mime_type ?? mime, size: info.size ?? data.byteLength },
    }
  } catch (error) {
    throw bot.classify(error)
  }
}

export default uploadResource
