/**
 * `@local/dsh-mattermost/kb-tools` — read-only `kb_search` / `kb_read` tools over the department KB.
 *
 * Access rules (design §4.6/§7.4):
 * - the root must contain `.dept-kb-root.json` (`schema_version: 1`, `kind: 'department-kb'`); a missing or
 *   invalid marker fails closed at plugin start; the personal KB (`~/workspace/kb`, or `PERSONAL_KB_DIR`)
 *   is refused even if it carries a marker;
 * - search loads `wiki/**\/*.md`, `spaces\/*\/wiki/**\/*.md`, `spaces\/*\/README.md` and `README.md` (same
 *   set as the existing Super-agent), skipping `index.md`, `log.md`, `治理日志.md`;
 * - `kb_read` refuses absolute paths, `..`, symlink escapes, `people/` and `drafts/`, and files above 64 KiB;
 * - no generic fs read/glob/grep tool is provided by this package.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'

/** Largest file `kb_read` returns. */
export const MAX_READ_BYTES = 64 * 1024
/** Largest staged inbound attachment `read_inbound_file` returns. */
export const MAX_INBOUND_READ_BYTES = 64 * 1024
/** Default number of search results. */
export const DEFAULT_SEARCH_LIMIT = 5
/** Maximum number of search results one call may ask for. */
export const MAX_SEARCH_LIMIT = 10
/** Files never indexed by `kb_search` and not readable through `kb_read`. */
const KB_SKIP_NAMES = new Set(['index.md', 'log.md', '治理日志.md'])

/** Extensions known to be binary; `read_inbound_file` refuses them before reading. */
const BINARY_EXTENSIONS = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'tif', 'tiff', 'ico',
  'pdf', 'zip', 'gz', 'tar', 'rar', '7z',
  'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'odt', 'ods', 'odp',
  'mp3', 'mp4', 'mov', 'avi', 'mkv', 'wav', 'ogg', 'flac', 'webm',
  'exe', 'dll', 'so', 'dylib', 'bin', 'class', 'wasm', 'sqlite', 'db',
])

/** A KB access failure with a stable reason. */
export class KbError extends Error {
  constructor(message, code = 'kb') {
    super(message)
    this.name = 'KbError'
    this.code = code
  }
}

/** Whether `target` (a realpath) lies inside `root` (a realpath), allowing the root itself. */
export function isInside(root, target) {
  const rel = path.relative(root, target)
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel))
}

/**
 * Validate a department KB root. Fails closed on a missing/invalid marker and never accepts the personal KB.
 * @param {string} kbRoot - candidate directory.
 * @returns {string} the resolved realpath of the root.
 */
export function validateKbRoot(kbRoot) {
  if (typeof kbRoot !== 'string' || !kbRoot.trim()) {
    throw new KbError('DEPT_KB_DIR is not set; refusing to start the KB tools', 'configuration')
  }
  let root
  try {
    root = fs.realpathSync(path.resolve(kbRoot))
  } catch {
    throw new KbError(`department KB root does not exist: ${kbRoot}`, 'configuration')
  }
  const personal = path.resolve(process.env.PERSONAL_KB_DIR || path.join(os.homedir(), 'workspace', 'kb'))
  let personalReal
  try {
    personalReal = fs.realpathSync(personal)
  } catch {
    personalReal = personal
  }
  if (root === personalReal) {
    throw new KbError('refusing to use the personal knowledge base as the department KB', 'configuration')
  }
  const markerPath = path.join(root, '.dept-kb-root.json')
  let marker
  try {
    marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'))
  } catch {
    throw new KbError('department KB root has no valid .dept-kb-root.json marker', 'configuration')
  }
  if (!marker || marker.schema_version !== 1 || marker.kind !== 'department-kb') {
    throw new KbError('department KB marker is invalid (expected schema_version 1, kind department-kb)', 'configuration')
  }
  return root
}

/** Mixed Chinese/English tokenizer: ASCII words (len >= 2) and CJK bigrams. */
export function tokenize(text) {
  const lower = String(text ?? '').toLowerCase()
  const tokens = []
  for (const match of lower.matchAll(/[a-z0-9_]+|[\u4e00-\u9fff]+/g)) {
    const word = match[0]
    if (/^[\u4e00-\u9fff]+$/.test(word)) {
      if (word.length === 1) tokens.push(word)
      else for (let i = 0; i < word.length - 1; i++) tokens.push(word.slice(i, i + 2))
    } else if (word.length >= 2) {
      tokens.push(word)
    }
  }
  return tokens
}

/** Recursively list Markdown files under one directory, skipping symlinked directories. */
function listMarkdownFiles(dir, rootReal, out) {
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isSymbolicLink()) {
      // Follow a symlinked file only when its realpath stays in the KB; never follow a symlinked directory.
      let stat
      try {
        stat = fs.statSync(full)
      } catch {
        continue
      }
      if (stat.isDirectory()) continue
      if (!stat.isFile() || !entry.name.endsWith('.md')) continue
      let real
      try {
        real = fs.realpathSync(full)
      } catch {
        continue
      }
      if (!isInside(rootReal, real)) continue
      out.push({ full, real })
      continue
    }
    if (entry.isDirectory()) {
      listMarkdownFiles(full, rootReal, out)
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      out.push({ full, real: full })
    }
  }
}

/** Load the searchable documents of a validated KB root. */
export function loadKbDocuments(rootReal) {
  const candidates = []
  const addTree = (dir) => {
    const found = []
    listMarkdownFiles(dir, rootReal, found)
    candidates.push(...found)
  }
  const wiki = path.join(rootReal, 'wiki')
  if (fs.existsSync(wiki)) addTree(wiki)
  const spaces = path.join(rootReal, 'spaces')
  if (fs.existsSync(spaces)) {
    let dirs = []
    try {
      dirs = fs.readdirSync(spaces, { withFileTypes: true })
    } catch {
      dirs = []
    }
    for (const entry of dirs) {
      if (!entry.isDirectory()) continue
      const spaceDir = path.join(spaces, entry.name)
      const spaceWiki = path.join(spaceDir, 'wiki')
      if (fs.existsSync(spaceWiki)) addTree(spaceWiki)
      const readme = path.join(spaceDir, 'README.md')
      if (fs.existsSync(readme)) {
        try {
          const stat = fs.statSync(readme)
          if (stat.isFile()) candidates.push({ full: readme, real: fs.realpathSync(readme) })
        } catch {
          // Skip an unreadable spaces/<name>/README.md.
        }
      }
    }
  }
  const rootReadme = path.join(rootReal, 'README.md')
  if (fs.existsSync(rootReadme)) {
    try {
      if (fs.statSync(rootReadme).isFile()) candidates.push({ full: rootReadme, real: fs.realpathSync(rootReadme) })
    } catch {
      // Skip an unreadable root README.
    }
  }

  const seen = new Set()
  const documents = []
  for (const candidate of candidates) {
    if (seen.has(candidate.full)) continue
    seen.add(candidate.full)
    if (KB_SKIP_NAMES.has(path.basename(candidate.full))) continue
    if (!isInside(rootReal, candidate.real) || !fs.existsSync(candidate.real)) continue
    let text
    try {
      text = fs.readFileSync(candidate.real, 'utf8')
    } catch {
      continue
    }
    const titleMatch = /^#\s+(.+)$/m.exec(text)
    const rel = path.relative(rootReal, candidate.full).split(path.sep).join('/')
    documents.push({
      path: rel,
      title: titleMatch ? titleMatch[1].trim() : path.basename(candidate.full, '.md'),
      text,
      tokens: tokenize((titleMatch ? titleMatch[1] : '') + '\n' + text),
    })
  }
  return documents
}

/** Lightweight plain-text rendering for snippets. */
export function plainText(text) {
  return String(text ?? '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[`>*#_|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Snippet around the first query token occurrence (or the start of the document). */
export function snippetOf(text, query, maxLen = 300) {
  const plain = plainText(text)
  const lower = plain.toLowerCase()
  const tokens = tokenize(query).sort((a, b) => b.length - a.length)
  let at = -1
  for (const token of tokens) {
    const index = lower.indexOf(token)
    if (index >= 0 && (at < 0 || index < at)) at = index
  }
  if (at < 0) {
    return plain.length > maxLen ? plain.slice(0, maxLen) + '…' : plain
  }
  const half = Math.floor(maxLen / 2)
  const start = Math.max(0, at - half)
  const end = Math.min(plain.length, start + maxLen)
  return (start > 0 ? '…' : '') + plain.slice(start, end) + (end < plain.length ? '…' : '')
}

/** Rank documents for a query with a small BM25-style score and a title boost. */
export function rankDocuments(documents, query, limit = DEFAULT_SEARCH_LIMIT) {
  const queryTokens = tokenize(query)
  if (!queryTokens.length || !documents.length) return []
  const n = documents.length
  const df = new Map()
  for (const doc of documents) {
    for (const token of new Set(doc.tokens)) df.set(token, (df.get(token) ?? 0) + 1)
  }
  const avgLen = documents.reduce((sum, doc) => sum + doc.tokens.length, 0) / Math.max(n, 1)
  const scored = []
  for (const doc of documents) {
    const tf = new Map()
    for (const token of doc.tokens) tf.set(token, (tf.get(token) ?? 0) + 1)
    let score = 0
    for (const token of queryTokens) {
      const freq = tf.get(token)
      if (!freq) continue
      const docFreq = df.get(token) ?? 0
      const idf = Math.log(1 + (n - docFreq + 0.5) / (docFreq + 0.5))
      const denom = freq + 1.2 * (1 - 0.75 + 0.75 * doc.tokens.length / Math.max(avgLen, 1))
      score += idf * freq * 2.2 / denom
    }
    if (queryTokens.some(token => token.length >= 2 && doc.title.toLowerCase().includes(token))) {
      score *= 1.15
    }
    if (score > 0) scored.push({ score, doc })
  }
  scored.sort((a, b) => b.score - a.score || a.doc.path.localeCompare(b.doc.path))
  return scored.slice(0, limit).map(({ doc }) => ({ ...doc, snippet: snippetOf(doc.text, query) }))
}

/**
 * Build the KB service (validation + document index) without registering tools.
 * @param {{ kbRoot?: string }} [options]
 */
export function createKbService(options = {}) {
  const kbRoot = options.kbRoot
    ?? process.env.DEPT_KB_DIR
    ?? path.join(os.homedir(), 'workspace', 'dept-kb')
  const root = validateKbRoot(kbRoot)
  const documents = loadKbDocuments(root)
  return {
    root,
    documents,
    search(query, limit = DEFAULT_SEARCH_LIMIT) {
      const text = String(query ?? '').trim()
      if (!text) return []
      const n = Math.max(1, Math.min(MAX_SEARCH_LIMIT, Math.trunc(limit) || DEFAULT_SEARCH_LIMIT))
      return rankDocuments(documents, text, n).map(doc => ({
        title: doc.title,
        path: doc.path,
        snippet: doc.snippet,
      }))
    },
    async read(relativePath) {
      return await readKbFile(root, relativePath)
    },
  }
}

/** Whether `parts` names one of the published Markdown articles `kb_search` indexes. */
export function isAllowedKbReadParts(parts) {
  if (!Array.isArray(parts) || parts.length === 0) return false
  if (parts.some(part => !part || part.startsWith('.') || part === '..' || part === '.')) return false
  if (KB_SKIP_NAMES.has(parts[parts.length - 1])) return false
  if (parts.length === 1) return parts[0].toLowerCase() === 'readme.md'
  if (parts[0] === 'wiki') {
    return parts.length >= 2 && parts[parts.length - 1].toLowerCase().endsWith('.md')
  }
  if (parts[0] === 'spaces') {
    if (parts.length === 3 && parts[2].toLowerCase() === 'readme.md') return true
    if (parts.length >= 4 && parts[2] === 'wiki' && parts[parts.length - 1].toLowerCase().endsWith('.md')) return true
  }
  return false
}

/** Validate a model-supplied path and read one KB file. */
export async function readKbFile(rootReal, relativePath) {
  if (typeof relativePath !== 'string' || !relativePath.trim()) {
    throw new KbError('path is required', 'invalid')
  }
  const raw = relativePath.trim()
  if (raw.includes('\0')) throw new KbError('path contains a NUL byte', 'invalid')
  if (path.isAbsolute(raw) || raw.startsWith('/') || raw.startsWith('\\')) {
    throw new KbError(`path must be relative to the department KB: ${raw}`, 'invalid')
  }
  const parts = raw.split(/[\\/]+/).filter(part => part.length > 0)
  if (parts.length === 0) throw new KbError('path is empty', 'invalid')
  if (parts.some(part => part === '.' || part === '..')) {
    throw new KbError(`path traversal is not allowed: ${raw}`, 'invalid')
  }
  const first = parts[0].toLowerCase()
  if (first === 'people' || first === 'drafts') {
    throw new KbError(`reading ${parts[0]}/ is not allowed`, 'invalid')
  }
  // R6: kb_read is limited to the same published article set kb_search indexes; hidden files/directories
  // (e.g. .git/config), raw/, templates/, AGENTS.md and index/log/governance files are not readable.
  if (parts.some(part => part.startsWith('.'))) {
    throw new KbError(`hidden files or directories are not readable: ${raw}`, 'invalid')
  }
  if (!isAllowedKbReadParts(parts)) {
    throw new KbError(`kb_read only reads published wiki/space README Markdown articles: ${raw}`, 'invalid')
  }
  const candidate = path.resolve(rootReal, ...parts)
  if (!isInside(rootReal, candidate)) throw new KbError(`path escapes the department KB: ${raw}`, 'invalid')
  let real
  try {
    real = await fs.promises.realpath(candidate)
  } catch {
    throw new KbError(`file not found: ${raw}`, 'not-found')
  }
  if (!isInside(rootReal, real)) throw new KbError(`path escapes the department KB: ${raw}`, 'invalid')
  const stat = await fs.promises.stat(real)
  if (!stat.isFile()) throw new KbError(`not a regular file: ${raw}`, 'invalid')
  if (stat.size > MAX_READ_BYTES) {
    throw new KbError(`file is ${stat.size} bytes, over the ${MAX_READ_BYTES}-byte limit`, 'limit')
  }
  const text = await fs.promises.readFile(real, 'utf8')
  const rel = path.relative(rootReal, candidate).split(path.sep).join('/')
  return { path: rel, bytes: Buffer.byteLength(text), text }
}

/** Default session working directory (the same default the bundled router uses). */
export function defaultSessionCwd() {
  return process.env.DSH_MATTERMOST_CWD
    || path.join(process.env.HOME || os.homedir(), 'workspace', 'dept-platform', 'dsh-mattermost', 'workspace')
}

/** Resolve every path component between `root` (a realpath) and `candidate` and refuse symlinks. */
async function assertNoSymlinkComponents(root, candidate) {
  const relative = path.relative(root, candidate)
  let current = root
  for (const part of relative.split(path.sep)) {
    if (!part) continue
    current = path.join(current, part)
    let stat
    try {
      stat = await fs.promises.lstat(current)
    } catch {
      throw new KbError(`file not found: ${relative}`, 'not-found')
    }
    if (stat.isSymbolicLink()) {
      throw new KbError('symbolic links are not allowed in inbound attachments', 'invalid')
    }
  }
}

/** Stable chat directory name used by dsh-im's `im_read_file` staging path (`sha256(chatKey)[:8]`). */
export function inboundChatDirectory(chatKey) {
  return createHash('sha256').update(String(chatKey)).digest('hex').slice(0, 8)
}

/**
 * Chat directories granted to the calling session (its own bindings and hosted ancestors), in the same
 * directory-name form `im_read_file` uses under `.dsh/im/`.
 * @param {object | undefined} im - `ctx.im`.
 * @param {object | undefined} exec - tool execution context (`exec.agent.session.id`).
 * @returns {string[]} chat directory names.
 */
export function sessionChatDirectories(im, exec) {
  const sessionId = exec?.agent?.session?.id
  if (!im || typeof im.sessions?.of !== 'function' || !sessionId) return []
  const dirs = new Set()
  const seen = new Set()
  let record = im.sessions.of(sessionId)
  while (record && !seen.has(record)) {
    seen.add(record)
    for (const binding of Array.isArray(record.bindings) ? record.bindings : []) {
      if (typeof binding?.chat === 'string' && binding.chat) dirs.add(inboundChatDirectory(binding.chat))
    }
    if (!record.parent) break
    record = typeof im.sessions.get === 'function' ? im.sessions.get(record.parent) : undefined
  }
  return [...dirs]
}

/**
 * Resolve one inbound attachment staged by `im_read_file` within the calling session's own chat
 * directory. Shared by `read_inbound_file` (text <= 64 KiB) and the business `read_attachment` tool
 * (PDF/Office/text extraction <= 50 MiB) so both enforce the same path boundary (R4).
 *
 * @param {string} cwdConfig - session working directory.
 * @param {string | undefined} inboundDirConfig - override of the `.dsh/im` base directory (absolute or cwd-relative).
 * @param {unknown} inputPath - path supplied by the model.
 * @param {string[]} allowedChatDirs - chat directory names granted to the calling session.
 * @param {string} [toolName] - tool name used in diagnostics.
 * @returns {Promise<{ cwdReal: string, rootReal: string, real: string, stat: import('node:fs').Stats, displayPath: string }>}
 */
export async function resolveInboundPath(
  cwdConfig,
  inboundDirConfig,
  inputPath,
  allowedChatDirs,
  toolName = 'read_inbound_file',
) {
  if (typeof inputPath !== 'string' || !inputPath.trim()) {
    throw new KbError('path is required', 'invalid')
  }
  if (!Array.isArray(allowedChatDirs) || allowedChatDirs.length === 0) {
    throw new KbError(`${toolName} requires an IM-hosted session bound to a chat`, 'ownership')
  }
  const chatDirs = [...new Set(allowedChatDirs.filter(dir => typeof dir === 'string' && /^[0-9a-f]{8}$/.test(dir)))]
  if (chatDirs.length === 0) {
    throw new KbError(`${toolName}: the session has no usable inbound chat directory`, 'ownership')
  }
  const raw = inputPath.trim()
  if (raw.includes('\0')) throw new KbError('path contains a NUL byte', 'invalid')
  let cwdReal
  try {
    cwdReal = await fs.promises.realpath(path.resolve(String(cwdConfig)))
  } catch {
    throw new KbError('session working directory does not exist', 'configuration')
  }
  const baseCandidate = inboundDirConfig
    ? path.resolve(cwdReal, String(inboundDirConfig))
    : path.join(cwdReal, '.dsh', 'im')
  let baseReal
  try {
    baseReal = await fs.promises.realpath(baseCandidate)
  } catch {
    throw new KbError('no inbound attachment directory yet (call im_read_file first to stage a file)', 'not-found')
  }
  if (!isInside(cwdReal, baseReal) || baseReal === cwdReal) {
    throw new KbError('inbound attachment directory escapes the session working directory', 'invalid')
  }
  let baseStat
  try {
    baseStat = await fs.promises.stat(baseReal)
  } catch {
    throw new KbError('inbound attachment directory is not readable', 'invalid')
  }
  if (!baseStat.isDirectory()) throw new KbError('inbound attachment path is not a directory', 'invalid')

  const roots = []
  for (const dir of chatDirs) {
    const rootCandidate = path.join(baseReal, dir)
    if (!isInside(baseReal, rootCandidate) || rootCandidate === baseReal) continue
    let real
    try {
      real = await fs.promises.realpath(rootCandidate)
    } catch {
      continue
    }
    if (!isInside(baseReal, real) || real === baseReal) {
      throw new KbError('inbound chat directory escapes the inbound attachment directory', 'invalid')
    }
    let stat
    try {
      stat = await fs.promises.stat(real)
    } catch {
      continue
    }
    if (!stat.isDirectory()) throw new KbError('inbound chat path is not a directory', 'invalid')
    roots.push(real)
  }
  if (roots.length === 0) {
    throw new KbError('no inbound attachments staged for this chat yet (call im_read_file first to stage a file)', 'not-found')
  }

  const candidates = path.isAbsolute(raw)
    ? [path.resolve(raw)]
    : [...new Set([path.resolve(cwdReal, raw), ...roots.map(root => path.resolve(root, raw))])]
  let chosen
  let chosenRoot
  let sawInside = false
  for (const candidate of candidates) {
    const root = roots.find(candidateRoot => isInside(candidateRoot, candidate) && candidate !== candidateRoot)
    if (!root) continue
    sawInside = true
    let stat
    try {
      stat = await fs.promises.lstat(candidate)
    } catch (error) {
      if (error && typeof error === 'object' && error.code === 'ENOENT') continue
      throw new KbError(`cannot inspect inbound file: ${error instanceof Error ? error.message : String(error)}`, 'invalid')
    }
    if (stat.isSymbolicLink()) throw new KbError('symbolic links are not allowed in inbound attachments', 'invalid')
    if (!stat.isFile()) throw new KbError('inbound path is not a regular file', 'invalid')
    chosen = candidate
    chosenRoot = root
    break
  }
  if (!chosen) {
    if (sawInside) throw new KbError(`file not found: ${raw}`, 'not-found')
    throw new KbError(`path is outside the session inbound attachment directory: ${raw}`, 'invalid')
  }
  await assertNoSymlinkComponents(chosenRoot, chosen)
  let real
  try {
    real = await fs.promises.realpath(chosen)
  } catch {
    throw new KbError(`file not found: ${raw}`, 'not-found')
  }
  if (!isInside(chosenRoot, real) || path.resolve(real) !== path.resolve(chosen)) {
    throw new KbError(`path escapes the inbound attachment directory: ${raw}`, 'invalid')
  }
  const stat = await fs.promises.stat(real)
  if (!stat.isFile()) throw new KbError('inbound path is not a regular file', 'invalid')
  const displayPath = isInside(cwdReal, real)
    ? path.relative(cwdReal, real).split(path.sep).join('/')
    : path.basename(real)
  return { cwdReal, rootReal: chosenRoot, real, stat, displayPath }
}

/**
 * Read the UTF-8 text of one inbound attachment staged by `im_read_file`.
 *
 * R4: only files inside the calling session's own chat directories are readable. `im_read_file` stages
 * under `<cwd>/.dsh/im/<sha256(chatKey)[:8]>/<seq.idx-name>`; the tool resolves the chat keys from the
 * session bindings (and hosted ancestors) and refuses any other chat directory. Absolute paths returned
 * by `im_read_file` and cwd-/root-relative paths are accepted. Symlinks (anywhere below the chat root),
 * paths escaping the allowed roots, binary files (known binary extensions, NUL bytes or invalid UTF-8)
 * and files over 64 KiB are refused.
 *
 * @param {string} cwdConfig - session working directory.
 * @param {string | undefined} inboundDirConfig - override of the `.dsh/im` base directory (absolute or cwd-relative).
 * @param {unknown} inputPath - path supplied by the model.
 * @param {string[]} allowedChatDirs - chat directory names granted to the calling session.
 * @returns {Promise<{ path: string, bytes: number, text: string }>}
 */
export async function readInboundFile(cwdConfig, inboundDirConfig, inputPath, allowedChatDirs) {
  const { real, stat, displayPath } = await resolveInboundPath(cwdConfig, inboundDirConfig, inputPath, allowedChatDirs)
  const extension = path.extname(real).slice(1).toLowerCase()
  if (BINARY_EXTENSIONS.has(extension)) {
    throw new KbError(`binary file type .${extension || '?'} is not readable as text; use im_read_image for images`, 'invalid')
  }
  if (stat.size > MAX_INBOUND_READ_BYTES) {
    throw new KbError(`file is ${stat.size} bytes, over the ${MAX_INBOUND_READ_BYTES}-byte limit`, 'limit')
  }
  const bytes = await fs.promises.readFile(real)
  if (bytes.byteLength > MAX_INBOUND_READ_BYTES) {
    throw new KbError(`file is ${bytes.byteLength} bytes, over the ${MAX_INBOUND_READ_BYTES}-byte limit`, 'limit')
  }
  if (bytes.includes(0)) {
    throw new KbError('binary file (contains NUL bytes) is not readable as text', 'invalid')
  }
  let text
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw new KbError('binary or non-UTF-8 file is not readable as text', 'invalid')
  }
  return { path: displayPath, bytes: bytes.byteLength, text }
}

export const name = 'kb-tools'
export const inject = ['tools', 'im']

/**
 * Optional plugin configuration; `kbRoot` defaults to `DEPT_KB_DIR` (then `~/workspace/dept-kb`).
 * `cwd` is the session working directory used to locate `.dsh/im` for `read_inbound_file`.
 */
export const Config = z.object({
  kbRoot: z.string().description('部门知识库根目录（含 .dept-kb-root.json 标记）；默认取 DEPT_KB_DIR。'),
  cwd: z.string().description('会话工作目录（用于定位 .dsh/im 入站附件目录）；默认取 DSH_MATTERMOST_CWD 或本包 workspace。'),
  inboundDir: z.string().description('入站附件落盘目录覆盖（默认 <cwd>/.dsh/im）。'),
})

const render = (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]

/**
 * Register `kb_search`, `kb_read` and `read_inbound_file` on the preset's tool registry.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context with `tools`.
 * @param {{ kbRoot?: string, cwd?: string, inboundDir?: string }} [config]
 */
export function apply(ctx, config = {}) {
  const service = createKbService({ ...config.kbRoot === undefined ? {} : { kbRoot: config.kbRoot } })
  const sessionCwd = config.cwd ?? defaultSessionCwd()
  const im = ctx.im

  ctx.tools.register(defineTool({
    name: 'kb_search',
    description: 'Search the department dept-kb knowledge base (read-only) for articles relevant to a query. '
      + 'Returns titles, relative paths and snippets. Use kb_read to read a result in full.',
    parameters: {
      query: { type: 'string', required: true, description: 'Natural-language search query (Chinese or English).' },
      limit: { type: 'integer', description: 'Maximum number of results (1-10, default 5).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          results: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                title: { type: 'string', required: true },
                path: { type: 'string', required: true },
                snippet: { type: 'string', required: true },
              },
            },
          },
        },
      },
      render,
    },
    isConcurrencySafe: () => true,
    execute: (args) => Promise.resolve({ results: service.search(args.query, args.limit) }),
  }))

  ctx.tools.register(defineTool({
    name: 'kb_read',
    description: 'Read one file of the department dept-kb knowledge base (read-only). '
      + 'The path is relative to the KB root (for example wiki/示例.md); people/ and drafts/ are not readable.',
    parameters: {
      path: { type: 'string', required: true, description: 'Relative path inside dept-kb.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', required: true },
          bytes: { type: 'integer', required: true },
          text: { type: 'string', required: true },
        },
      },
      render,
    },
    isConcurrencySafe: () => true,
    execute: async (args) => await service.read(args.path),
  }))

  ctx.tools.register(defineTool({
    name: 'read_inbound_file',
    description: 'Read the UTF-8 text body of an inbound chat attachment after im_read_file has staged it in the '
      + 'session workspace. Only files inside this session chat\'s own inbound directory (.dsh/im/<chat>) are readable; '
      + 'other chat directories, symlinks, paths outside it, binary files (including PDF/images) and files over 64 KiB '
      + 'are refused. For images use im_read_image instead.',
    parameters: {
      path: { type: 'string', required: true, description: 'The path returned by im_read_file (inside .dsh/im).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', required: true },
          bytes: { type: 'integer', required: true },
          text: { type: 'string', required: true },
        },
      },
      render,
    },
    isConcurrencySafe: () => true,
    execute: async (args, exec) => await readInboundFile(
      sessionCwd,
      config.inboundDir,
      args.path,
      sessionChatDirectories(im, exec),
    ),
  }))
}
