/**
 * Mattermost `post` mode: Satori elements -> Mattermost Markdown + uploaded `file_ids`.
 *
 * Mattermost renders GFM (headings, lists, code, tables, links, quotes), so the mode serializes the element
 * tree back into GFM and turns every media element (`img`, `file`, `audio`, `video`) into a `ResourceRef`.
 * Uploads happen in core's prepare stage; `serialize` only reads the resolved file ids and builds the
 * request payload `{ kind: 'post', message, file_ids }`.
 *
 * Two modes do not exist: `post` is the only mode (`modeOrder = ['post']`). Interactive controls are not
 * registered and take the core fallback (reported in `RenderReport.degraded`); this PoC serves no callbacks.
 * A draft holds at most `maxFilesPerPost` attachments; extra attachments continue in further posts.
 */

import { defineMode, ElementRegistry } from '@deepseek-ai/cordis-plugin-im-core'
import {
  alignRow, cellText, codeSpan, escapeHref, escapeText, fenceBlock, quoteLines,
  sanitizeEmojiName, sanitizeMentionLabel, wrapInline,
} from './render.js'

/** Default maximum attachments per Mattermost post. */
export const MAX_FILES_PER_POST = 5
/** Mattermost's default maximum post size (characters). Used only as a declared limit. */
export const MAX_POST_CHARS = 16_383
/** Text of a continuation post that carries only the remaining attachments. */
export const CONTINUED_TEXT = '📎 附件（续）'

// ---------------------------------------------------------------------------------------------------------------
// Node model
//
// Every rendered node carries its text and the ResourceRefs collected below it:
//   inline  — inline text run
//   block   — standalone block (heading, list, code fence, quote, table, hr)
//   li      — one list item (consumed by ul/ol)
//   cell    — one table cell (consumed by tr)
//   row     — one table row (consumed by table)
//   media   — an attachment (`img` / `file` / `audio` / `video`), text is empty
// ---------------------------------------------------------------------------------------------------------------

const inline = (text, files = []) => ({ kind: 'inline', text, files })
const block = (text, files = []) => ({ kind: 'block', text, files })
const media = (files) => ({ kind: 'media', text: '', files })

/** All files below / inside one node, in order. */
function filesOf(node) {
  if (!node) return []
  if (Array.isArray(node.files) && node.files.length > 0) return node.files
  if (Array.isArray(node.cells)) return node.cells.flatMap(cell => cell.files ?? [])
  return []
}

/** Concatenated inline text of a rendered child list (block children are separated by newlines). */
function inlineText(nodes, separator = '') {
  let text = ''
  let files = []
  let previous = undefined
  for (const node of nodes) {
    if (node.kind === 'block' || node.kind === 'li' || node.kind === 'row') {
      if (previous !== undefined && text && !text.endsWith('\n')) text += separator || '\n'
    } else if (previous && (previous.kind === 'block' || previous.kind === 'row' || previous.kind === 'li') && text && !text.endsWith('\n')) {
      text += separator || '\n'
    }
    text += node.text ?? ''
    files = files.concat(filesOf(node))
    previous = node
  }
  return { text, files }
}

/** Wrap inline children in a marker pair, keeping collected files. */
function wrapChildren(open, close, nodes) {
  const { text, files } = inlineText(nodes)
  return inline(wrapInline(open, close, text), files)
}

/** Round-trip a media reference through core's prepare stage. */
function mediaNode(kind, el, ctx) {
  const src = el.attrs?.src
  const meta = {}
  if (kind === 'image') {
    if (Number.isFinite(el.attrs?.width)) meta.width = el.attrs.width
    if (Number.isFinite(el.attrs?.height)) meta.height = el.attrs.height
  } else if (typeof el.attrs?.name === 'string' && el.attrs.name) {
    meta.name = el.attrs.name
  }
  return media([ctx.resource(kind, src, meta)])
}

/** Inline element that simply forwards its rendered children (span, small). */
function passthroughChildren(el, ctx) {
  const { text, files } = inlineText(ctx.render(el.children))
  return inline(text, files)
}

/** List item text with nested blocks indented under the item. */
function listItemNode(el, ctx) {
  const rendered = ctx.render(el.children)
  const lines = []
  let files = []
  for (const node of rendered) {
    files = files.concat(filesOf(node))
    const text = node.text ?? ''
    if (!text) continue
    if (node.kind === 'block' && node.text.includes('\n') && lines.length > 0) {
      for (const line of text.split('\n')) lines.push(line ? `  ${line}` : '')
    } else {
      lines.push(text)
    }
  }
  return {
    kind: 'li',
    text: lines.join('\n'),
    files,
    checked: typeof el.attrs?.checked === 'boolean' ? el.attrs.checked : undefined,
  }
}

/** Build one Markdown list from rendered `li` nodes. */
function listNode(el, ctx, ordered) {
  const items = ctx.render(el.children).filter(node => node.kind === 'li')
  const start = ordered && Number.isFinite(el.attrs?.start) ? el.attrs.start : 1
  const lines = []
  let files = []
  let number = start
  for (const item of items) {
    files = files.concat(filesOf(item))
    const bullet = ordered ? `${number++}. ` : '- '
    const marker = typeof item.checked === 'boolean' ? `${bullet}${item.checked ? '[x]' : '[ ]'} ` : bullet
    const itemLines = String(item.text ?? '').split('\n')
    const first = itemLines[0] ?? ''
    // A nested list already starts with its own marker on a continuation line; keep it indented as-is.
    const isNestedList = itemLines.length > 1 && /^\s*(?:[-*+]|\d+\.)\s/.test(itemLines[1] ?? '')
    lines.push(`${marker}${first}`)
    const indent = ' '.repeat(marker.length)
    for (const line of itemLines.slice(1)) {
      if (!line) lines.push('')
      else lines.push(isNestedList ? `  ${line.trimStart()}` : `${indent}${line}`)
    }
  }
  return block(lines.join('\n'), files)
}

/** Build a GFM table from rendered `row` nodes. */
function tableNode(nodes, ctx) {
  const rows = nodes.filter(node => node.kind === 'row')
  if (!rows.length) return block('')
  const columns = Math.max(1, ...rows.map(row => row.cells.length))
  let files = rows.flatMap(row => row.files ?? [])
  const fmt = (row) => {
    const cells = []
    for (let column = 0; column < columns; column++) cells.push(cellText(row?.cells[column]?.text ?? ''))
    return `| ${cells.join(' | ')} |`
  }
  const aligns = []
  for (let column = 0; column < columns; column++) {
    const align = rows.map(row => row.cells[column]?.align).find(value => value === 'left' || value === 'center' || value === 'right')
    aligns.push(align)
  }
  const lines = [fmt(rows[0]), alignRow(aligns), ...rows.slice(1).map(fmt)]
  return block(lines.join('\n'), files)
}

/** Deduplicate resource refs by kind+src, preserving first-seen order. */
function uniqueFiles(files) {
  const seen = new Set()
  const out = []
  for (const ref of files) {
    if (!ref) continue
    const key = `${ref.kind}\u0000${ref.src}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(ref)
  }
  return out
}

/** Group root nodes into one Markdown body plus its attachments. */
function assembleBody(nodes) {
  const parts = []
  let inlineRun = ''
  let files = []
  for (const node of nodes) {
    files = files.concat(filesOf(node))
    if (node.kind === 'inline' || node.kind === 'media') {
      inlineRun += node.text ?? ''
      continue
    }
    if (inlineRun.trim()) parts.push(inlineRun.trim())
    inlineRun = ''
    if (node.text !== undefined && String(node.text).length > 0) parts.push(String(node.text))
  }
  if (inlineRun.trim()) parts.push(inlineRun.trim())
  return { text: parts.join('\n\n').trim(), files: uniqueFiles(files) }
}

// ---------------------------------------------------------------------------------------------------------------
// Mode
// ---------------------------------------------------------------------------------------------------------------

/**
 * Create the Mattermost `post` mode.
 * @param {object} [config]
 * @param {number} [config.maxFilesPerPost] - maximum attachments per Mattermost post.
 */
export function createPostMode(config = {}) {
  const maxFilesPerPost = config.maxFilesPerPost ?? MAX_FILES_PER_POST

  const elements = new ElementRegistry()
    .register('text', el => inline(escapeText(el.attrs.content)))
    .register('br', () => inline('\n'))
    .register('p', (el, ctx) => {
      const { text, files } = inlineText(ctx.render(el.children))
      return block(text, files)
    })
    .register('b', (el, ctx) => wrapChildren('**', '**', ctx.render(el.children)))
    .register('i', (el, ctx) => wrapChildren('*', '*', ctx.render(el.children)))
    .register('s', (el, ctx) => wrapChildren('~~', '~~', ctx.render(el.children)))
    .register('u', (el, ctx) => wrapChildren('<u>', '</u>', ctx.render(el.children)))
    .register('spoiler', (el, ctx) => wrapChildren('||', '||', ctx.render(el.children)))
    .register('code', (el, ctx) => inline(codeSpan(ctx.text(el.children))))
    .register('a', (el, ctx) => {
      const { text, files } = inlineText(ctx.render(el.children))
      const href = typeof el.attrs?.href === 'string' ? el.attrs.href.trim() : ''
      if (!href) return inline(text, files)
      const label = text || escapeText(href)
      return inline(`[${label}](${escapeHref(href)})`, files)
    })
    .register('at', el => {
      const type = el.attrs?.type ?? 'user'
      if (type === 'all') return inline('@all')
      if (type === 'here') return inline('@here')
      // R1: never interpolate a raw label into Markdown. Only a username-safe label becomes a raw
      // `@mention`; anything else is stripped to the allowed character set (empty ⇒ no mention).
      const label = sanitizeMentionLabel(el.attrs?.name ?? el.attrs?.id ?? '')
      return inline(label ? `@${label}` : '')
    }, { variants: ['user', 'all', 'here', 'role'] })
    .register('emoji', el => {
      // R1: only a safe short name becomes a raw `:name:`; otherwise no emoji is emitted.
      const name = sanitizeEmojiName(el.attrs?.id ?? el.attrs?.name ?? '')
      return inline(name ? `:${name}:` : '')
    })
    .register('span', (el, ctx) => passthroughChildren(el, ctx), { variants: ['color'] })
    .register('small', (el, ctx) => passthroughChildren(el, ctx))
    .register('h1', (el, ctx) => heading(1, el, ctx))
    .register('h2', (el, ctx) => heading(2, el, ctx))
    .register('h3', (el, ctx) => heading(3, el, ctx))
    .register('h4', (el, ctx) => heading(4, el, ctx))
    .register('h5', (el, ctx) => heading(5, el, ctx))
    .register('h6', (el, ctx) => heading(6, el, ctx))
    .register('ul', (el, ctx) => listNode(el, ctx, false))
    .register('ol', (el, ctx) => listNode(el, ctx, true))
    .register('li', (el, ctx) => listItemNode(el, ctx), { variants: ['checked', 'nested'] })
    .register('blockquote', (el, ctx) => {
      const { text, files } = inlineText(ctx.render(el.children), '\n\n')
      return block(quoteLines(text), files)
    })
    .register('pre', (el, ctx) => block(fenceBlock(ctx.text(el.children), el.attrs?.lang)), { variants: ['lang'] })
    .register('hr', () => block('---'))
    .register('table', (el, ctx) => tableNode(ctx.render(el.children), ctx), { variants: ['align'] })
    .register('tr', (el, ctx) => {
      const cells = ctx.render(el.children).filter(node => node.kind === 'cell')
      return { kind: 'row', text: '', cells, files: cells.flatMap(cell => cell.files ?? []) }
    })
    .register('th', (el, ctx) => tableCell(el, ctx, true))
    .register('td', (el, ctx) => tableCell(el, ctx, false), { variants: ['block'] })
    .register('img', (el, ctx) => mediaNode('image', el, ctx), { variants: ['inline'] })
    .register('audio', (el, ctx) => mediaNode('file', el, ctx))
    .register('video', (el, ctx) => mediaNode('file', el, ctx))
    .register('file', (el, ctx) => mediaNode('file', el, ctx))
    .envelope('title')

  function heading(level, el, ctx) {
    const { text, files } = inlineText(ctx.render(el.children))
    return block(`${'#'.repeat(level)} ${text}`.trimEnd(), files)
  }

  function tableCell(el, ctx, header) {
    const { text, files } = inlineText(ctx.render(el.children))
    return { kind: 'cell', text, files, header, align: el.attrs?.align }
  }

  function assemble(nodes, envelope, ctx) {
    const body = assembleBody(nodes)
    let text = body.text
    if (envelope.title) {
      const title = ctx.text(envelope.title.children).trim()
      const subtitle = typeof envelope.title.attrs?.subtitle === 'string' ? envelope.title.attrs.subtitle.trim() : ''
      const head = []
      if (title) head.push(`# ${escapeText(title)}`)
      if (subtitle) head.push(`*${escapeText(subtitle)}*`)
      if (head.length) text = [head.join('\n'), text].filter(part => part.length > 0).join('\n\n')
    }
    const files = body.files
    if (files.length <= maxFilesPerPost) {
      return [{ kind: 'post', text, files }]
    }
    const drafts = []
    for (let index = 0; index < files.length; index += maxFilesPerPost) {
      const chunk = files.slice(index, index + maxFilesPerPost)
      drafts.push({
        kind: 'post',
        text: drafts.length === 0 ? text : CONTINUED_TEXT,
        files: chunk,
      })
    }
    return drafts
  }

  function serialize(prepared, _ctx) {
    const draft = prepared.draft
    const fileIds = draft.files
      .map(ref => prepared.resolved.get(ref)?.key)
      .filter(key => typeof key === 'string' && key.length > 0)
    return { kind: 'post', message: draft.text, file_ids: fileIds }
  }

  return defineMode()({
    id: 'post',
    elements,
    limits: {
      'limit.text.chars': MAX_POST_CHARS,
      'limit.message.parts': 10,
    },
    assemble,
    serialize,
  })
}

export default createPostMode
