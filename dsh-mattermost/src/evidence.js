/**
 * Evidence collection and the automatic "依据（可复查）" footer.
 *
 * Only successful read-tool results are recorded.  The model may write its own inline references;
 * this footer is an independent, mechanical list of the exact KB paths, code locations and deploy_1
 * records that the current turn's tools actually returned, so a reader can verify the answer.
 */

import { markdown } from '@deepseek-ai/cordis-plugin-im-markdown'

/** Maximum distinct evidence entries kept for one turn (the footer itself is capped separately). */
export const MAX_EVIDENCE = 32
/** Maximum evidence lines shown in the automatic footer. */
export const MAX_FOOTER = 8

const CODE_SEARCH_TOOLS = new Set(['search_code'])
const CODE_READ_TOOLS = new Set(['read_code'])
const CODE_INFO_TOOLS = new Set(['repo_info'])
const KB_SEARCH_TOOLS = new Set(['kb_search'])
const KB_READ_TOOLS = new Set(['kb_read'])
const ATTACHMENT_TOOLS = new Set(['read_attachment', 'read_inbound_file'])

const DEVICE_ID_ARGS = ['run_id', 'model_id', 'container']

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function shortCommit(value) {
  const commit = text(value)
  return commit ? commit.slice(0, 8) : ''
}

function addDeviceIds(ids, args) {
  for (const key of DEVICE_ID_ARGS) {
    const value = args?.[key]
    if (typeof value === 'string' && value.trim()) ids.push(`${key}=${value.trim()}`)
  }
}

/**
 * Turn one successful tool result into normalized evidence items.
 * @param {string} toolName
 * @param {unknown} args
 * @param {unknown} value
 * @returns {{ items: object[], commits: Record<string, string> }}
 */
export function extractEvidence(toolName, args, value) {
  const result = asObject(value)
  const toolArgs = asObject(args)
  const items = []
  const commits = {}

  if (KB_SEARCH_TOOLS.has(toolName) && Array.isArray(result.results)) {
    for (const entry of result.results) {
      const path = text(entry?.path)
      if (!path) continue
      items.push({ kind: 'kb', path, title: text(entry?.title) })
    }
  }
  if (KB_READ_TOOLS.has(toolName)) {
    const path = text(result.path)
    if (path) items.push({ kind: 'kb', path, title: '' })
  }

  if (CODE_INFO_TOOLS.has(toolName) && Array.isArray(result.repos)) {
    for (const repo of result.repos) {
      const name = text(repo?.repo)
      const commit = shortCommit(repo?.commit)
      if (name && commit) commits[name] = commit
    }
  }
  if (CODE_SEARCH_TOOLS.has(toolName) && Array.isArray(result.results)) {
    for (const hit of result.results) {
      const repo = text(hit?.repo)
      const path = text(hit?.path)
      const line = Number.isInteger(hit?.line) ? hit.line : undefined
      if (!repo || !path || line === undefined) continue
      items.push({ kind: 'code', repo, path, start: line, end: line, commit: shortCommit(hit?.commit) })
    }
  }
  if (CODE_READ_TOOLS.has(toolName)) {
    const repo = text(result.repo)
    const path = text(result.path)
    const start = Number.isInteger(result.start_line) ? result.start_line : undefined
    const end = Number.isInteger(result.end_line) ? result.end_line : start
    if (repo && path && start !== undefined) {
      items.push({ kind: 'code', repo, path, start, end, commit: shortCommit(result.commit) })
    }
  }

  if (ATTACHMENT_TOOLS.has(toolName)) {
    const path = text(result.path)
    if (path) items.push({ kind: 'attachment', path })
  }

  if (toolName.startsWith('deploy1_')) {
    const fetchedAt = text(result.fetched_at)
    const ids = []
    addDeviceIds(ids, toolArgs)
    items.push({
      kind: 'device',
      tool: toolName,
      ids,
      fetchedAt,
    })
  }

  return { items, commits }
}

function evidenceKey(item) {
  if (item.kind === 'kb') return `kb:${item.path}`
  if (item.kind === 'code') return `code:${item.repo}/${item.path}:${item.start}-${item.end}`
  if (item.kind === 'device') return `device:${item.tool}|${item.ids.join(',')}|${item.fetchedAt}`
  return `attachment:${item.path}`
}

/**
 * Per-session evidence for the current turn. `begin` resets on activity start and `end` releases the
 * turn; a tool result without an open turn creates a bucket so a missed start still leaves evidence.
 */
export class EvidenceStore {
  constructor({ max = MAX_EVIDENCE } = {}) {
    this.max = max
    /** @type {Map<string, { items: Map<string, object>, commits: Map<string, string> }>} */
    this.turns = new Map()
  }

  begin(sessionId) {
    if (typeof sessionId !== 'string' || !sessionId) return
    const turn = { items: new Map(), commits: new Map() }
    this.turns.set(sessionId, turn)
    return turn
  }

  end(sessionId, expected) {
    if (expected !== undefined && this.turns.get(sessionId) !== expected) return
    this.turns.delete(sessionId)
  }

  dispose() {
    this.turns.clear()
  }

  /**
   * Record a `tools/result` event.  Failures and non-answer tools are ignored.
   * @param {{ name?: string, arguments?: unknown, agent?: { session?: { id?: string } } }} exec
   * @param {{ isError?: boolean, value?: unknown }} result
   */
  addToolResult(exec, result) {
    const sessionId = exec?.agent?.session?.id
    const toolName = exec?.name
    if (typeof sessionId !== 'string' || !sessionId || typeof toolName !== 'string') return
    if (!result || result.isError) return
    const { items, commits } = extractEvidence(toolName, exec.arguments, result.value)
    if (items.length === 0 && Object.keys(commits).length === 0) return

    let turn = this.turns.get(sessionId)
    if (!turn) {
      turn = { items: new Map(), commits: new Map() }
      this.turns.set(sessionId, turn)
    }
    for (const [repo, commit] of Object.entries(commits)) {
      turn.commits.set(repo, commit)
      // A search can run before repo_info; fill its commit once the repo HEAD becomes known.
      for (const item of turn.items.values()) {
        if (item.kind === 'code' && item.repo === repo && !item.commit) item.commit = commit
      }
    }
    for (const item of items) {
      if (item.kind === 'code' && !item.commit && turn.commits.has(item.repo)) {
        item.commit = turn.commits.get(item.repo)
      }
      const key = evidenceKey(item)
      const existing = turn.items.get(key)
      if (existing) {
        if (!existing.title && item.title) existing.title = item.title
        if (!existing.commit && item.commit) existing.commit = item.commit
        continue
      }
      if (turn.items.size >= this.max) continue
      turn.items.set(key, item)
    }
  }

  /** Evidence for one session in insertion order. */
  items(sessionId) {
    return [...(this.turns.get(sessionId)?.items.values() ?? [])]
  }
}

function codeLocation(item) {
  const range = item.start === item.end ? String(item.start) : `${item.start}-${item.end}`
  return `${item.repo}/${item.path}:${range}`
}

/**
 * Render the automatic footer.  Paths are plain text in backticks (not Markdown links), matching the
 * persona's no-link policy and the media guard.
 * @param {object[]} items
 * @returns {string}
 */
export function formatEvidence(items) {
  if (!Array.isArray(items) || items.length === 0) return ''
  const lines = ['', '**依据（可复查）**']
  for (const item of items) {
    if (item.kind === 'kb') {
      lines.push(`- 知识库：${item.title ? `${item.title} — ` : ''}\`${item.path}\``)
    } else if (item.kind === 'code') {
      const commit = item.commit ? ` @ \`${item.commit}\`` : ''
      lines.push(`- 代码：\`${codeLocation(item)}\`${commit}`)
    } else if (item.kind === 'device') {
      const ids = item.ids?.length ? ` ${item.ids.join(' ')}` : ''
      const fetched = item.fetchedAt ? `，fetched_at \`${item.fetchedAt}\`` : ''
      lines.push(`- 设备：\`${item.tool}${ids}\`${fetched}`)
    } else if (item.kind === 'attachment') {
      lines.push(`- 附件：\`${item.path}\``)
    }
  }
  return lines.join('\n')
}

function contentText(value) {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(contentText).filter(Boolean).join('\n')
  if (typeof value !== 'object') return ''
  if (['file', 'img', 'audio', 'video'].includes(value.type)) return ''
  if (value.type === 'text' || value.type === 'markdown') {
    return typeof value.attrs?.content === 'string' ? value.attrs.content : ''
  }
  if (Array.isArray(value.children)) return contentText(value.children)
  return ''
}

function isMentioned(item, text) {
  if (item.kind === 'kb') {
    return text.includes(item.path) || (item.title.length >= 2 && text.includes(item.title))
  }
  if (item.kind === 'code') {
    return text.includes(item.path) || text.includes(`${item.repo}/${item.path}`)
  }
  if (item.kind === 'device') {
    if (text.includes(item.tool)) return true
    return (item.ids ?? []).some((id) => text.includes(id)
      || (id.includes('=') && text.includes(id.slice(id.indexOf('=') + 1))))
  }
  if (item.kind === 'attachment') return text.includes(item.path)
  return false
}

/**
 * Append the current turn's evidence to one text publication.  File-only, empty and dropped
 * publications are left untouched.  Returns whether a footer was added.
 * @param {{ content: unknown, options?: { session?: string }, drop?: string }} outgoing
 * @param {EvidenceStore} store
 */
export function appendEvidence(outgoing, store) {
  if (!outgoing || outgoing.drop) return false
  const sessionId = outgoing.options?.session
  if (typeof sessionId !== 'string' || !sessionId) return false
  const all = store.items(sessionId)
  if (all.length === 0) return false
  const answer = contentText(outgoing.content)
  if (!answer.trim()) return false
  const mentioned = all.filter((item) => isMentioned(item, answer))
  const items = (mentioned.length > 0 ? mentioned : all).slice(0, MAX_FOOTER)
  const footer = markdown(formatEvidence(items))
  if (Array.isArray(outgoing.content)) {
    outgoing.content = [...outgoing.content, footer]
  } else if (typeof outgoing.content === 'string') {
    outgoing.content = [markdown(outgoing.content), footer]
  } else if (outgoing.content && typeof outgoing.content === 'object') {
    // `im_reply` / `im_send` pass a single element (usually a `<markdown>` block), not an array.
    outgoing.content = [outgoing.content, footer]
  } else {
    return false
  }
  return true
}
