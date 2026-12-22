/**
 * `@local/dsh-mattermost/router` — thread -> DSH session routing plus the outbound media guard.
 *
 * Routing (`ctx.on('im/message')`):
 * - only Mattermost bots, admitted `writable` sources and addressed (`@bot` / direct) messages;
 * - `threadRoot = message.thread?.root ?? message.thread?.id ?? message.id`;
 * - session key `im:thread:<chatKey>:<threadRoot>`, owner `mattermost-router`;
 * - binding `{ chat, writable: true, home: true, thread: threadRoot }`;
 * - `deliver` with `id = message.key` (idempotent with intake retry), `mode = config.delivery`,
 *   `content = [message]`, `trigger = message`, `media: true`.
 *
 * The adapter keeps no mapping; `dsh-im` persists `im_sessions` and Session logs under `$DSH_HOME`, which is
 * what makes the same thread resume the same session after a restart.
 *
 * Media guard (`ctx.on('im/before-send')`):
 * - inspects every media element (`img` / `audio` / `video` / `file`, and `video[poster]`), every `<a>`
 *   link, every `<at>` / `<emoji>` attribute (R1) and every media/link produced when parsing `<markdown>`
 *   source or a raw string content with `im-markdown`;
 * - allows only `file:` paths whose realpath lies inside `outboxDir`, and `data:` / `base64:` within the
 *   configured inline limit;
 * - everything else sets `outgoing.drop` (never throws: `dsh-im` treats a throwing listener as "send as is").
 * - The guard is fail-closed: an internal error also sets `drop`.
 *
 * Evidence, typing and status reaction (`tools/result` and `im/activity`):
 * - successful read-tool results for the current hosted turn are collected per session;
 * - on `im/activity` start the evidence bucket is reset, a native Mattermost typing indicator is
 *   refreshed every two seconds and a ⏳ reaction is added to the question post; on end all three
 *   are stopped/cleared/removed;
 * - `im/before-send` appends the current turn's "依据（可复查）" footer to text publications before the
 *   media guard inspects the final content.
 * - if a `done` turn made no outgoing publication, `ReplyFallback` publishes the trailing assistant
 *   text after the last tool call to the trigger thread (evidence and media guard still apply).
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import z from '@deepseek-ai/schemastery'
import { fromMarkdown } from '@deepseek-ai/cordis-plugin-im-markdown'
import { isAllowedEmojiName, isAllowedMentionLabel } from './adapter/modes/render.js'
import { appendEvidence, EvidenceStore } from './evidence.js'
import { ReplyFallback } from './fallback.js'
import { StatusReactions } from './progress.js'
import { TypingIndicators } from './typing.js'

/** Default tool restriction of the hosted session (IM + read-only KB/code + sandbox/attachment tools; t13). */
export const DEFAULT_TOOL_ALLOW = [
  'im_read', 'im_history', 'im_read_image', 'im_read_file',
  'im_send', 'im_reply', 'im_send_file',
  'kb_search', 'kb_read', 'read_inbound_file',
  'search_code', 'read_code', 'list_code_files', 'repo_info',
  'execute_python', 'read_attachment',
  'deploy1_system_status', 'deploy1_docker_ps', 'deploy1_docker_logs', 'deploy1_disk', 'deploy1_uptime',
  'deploy1_list_models', 'deploy1_list_runs', 'deploy1_get_run', 'deploy1_get_gantt_data', 'deploy1_get_model', 'deploy1_read_model',
  'deploy1_update_model', 'deploy1_trial_model',
]

/** Default maximum inline `data:` / `base64:` payload accepted by the media guard (10 MiB). */
export const DEFAULT_MAX_INLINE_BYTES = 10 * 1024 * 1024

export const name = 'mattermost-router'
/** `ctx.im.sessions` and the `im/message` / `im/before-send` events. */
export const inject = ['im']

/** Router + guard configuration. */
export const Config = z.object({
  /** Agent preset id mounted for each thread session (e.g. `mattermost-bot`). */
  agentPreset: z.string().required(),
  /** Model provider route configured in the profile. */
  provider: z.string().required(),
  /** Model id configured in the profile. */
  model: z.string().required(),
  /** Absolute working directory of the hosted session. */
  cwd: z.string().required(),
  /** Delivery mode of each message: `followup` (new turn) or `steer` (join a running turn). */
  delivery: z.union(['followup', 'steer']).default('followup'),
  /** Tool restriction for the hosted session. */
  restrict: z.object({
    allow: z.array(z.string()).default([...DEFAULT_TOOL_ALLOW]),
    deny: z.array(z.string()),
  }),
  /** Directory whose realpath is the only local filesystem location media may be sent from. */
  outboxDir: z.string().required(),
  /** Platforms this router handles; default `['mattermost']`. */
  allowedPlatforms: z.array(z.string()).default(['mattermost']),
  /** Maximum inline `data:` / `base64:` bytes accepted by the media guard. */
  maxInlineBytes: z.natural().min(1).default(DEFAULT_MAX_INLINE_BYTES),
  /** Publish the final assistant text when a completed turn made no outbound publication. */
  replyFallback: z.boolean().default(true),
}).description('Mattermost 线程会话路由与出站媒体守卫')

/** Deterministic session key and thread root of one admitted message. */
export function threadTargetOf(message) {
  const threadRoot = message.thread?.root ?? message.thread?.id ?? message.id
  return {
    threadRoot,
    key: `im:thread:${message.chat.key}:${threadRoot}`,
    chatKey: message.chat.key,
  }
}

/**
 * Per-turn trigger header for write-tool authorization (t13/t14 design §5).
 * The identity tracker parses this exact prefix from the claimed IM message.  Returns `undefined`
 * for a malformed sender id; write tools then fail closed rather than trusting an unverified id.
 * @param {object} message - `ImMessage` with `sender.id`.
 * @returns {string | undefined}
 */
export function triggerHeader(message) {
  const userId = message?.sender?.id
  if (typeof userId !== 'string' || !/^[A-Za-z0-9_-]{1,96}$/.test(userId)) return undefined
  const seq = Number.isSafeInteger(message?.seq) && message.seq >= 0 ? message.seq : 0
  return `<im-trigger v="1" user="${userId}" seq="${seq}" />`
}

/**
 * Create the `im/message` waterfall listener.
 * @param {object} config - resolved router config.
 * @param {object} im - `ctx.im` (only `sessions` is used).
 */
export function createMessageHandler(config, im) {
  return async function handleMessage(event, next) {
    const { message, source, bot } = event
    if (!config.allowedPlatforms.includes(bot.platform)) return next()
    if (!source.writable) return next()
    if (!message.addressed) return next()
    const { threadRoot, key, chatKey } = threadTargetOf(message)
    const record = await im.sessions.ensure({
      key,
      owner: 'mattermost-router',
      composition: {
        agentPreset: config.agentPreset,
        cwd: config.cwd,
        provider: config.provider,
        model: config.model,
        ...config.restrict ? { restrict: config.restrict } : {},
      },
      bindings: [{ chat: chatKey, writable: true, home: true, thread: threadRoot }],
      meta: {
        platform: 'mattermost',
        botId: bot.id,
        channelId: message.chat.ref.id,
        threadRoot,
      },
    })
    const header = triggerHeader(message)
    await im.sessions.deliver(record.sessionId, {
      id: message.key,
      mode: config.delivery,
      content: [message],
      trigger: message,
      media: true,
      ...(header === undefined ? {} : { header }),
    })
    return { kind: 'handled', by: 'mattermost-router', sessions: [record.sessionId] }
  }
}

/** Whether `target` (a realpath) lies strictly inside `root` (a realpath). */
export function isInsideDirectory(root, target) {
  const rel = path.relative(root, target)
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return false
  return true
}

/** Approximate decoded byte length of one inline source (`data:` or `base64:`). */
export function inlineByteLength(src) {
  if (src.startsWith('data:')) {
    const comma = src.indexOf(',')
    if (comma < 0) return undefined
    const meta = src.slice(5, comma)
    const payload = src.slice(comma + 1)
    if (/;base64$/i.test(meta)) return Buffer.byteLength(payload, 'base64')
    try {
      return Buffer.byteLength(decodeURIComponent(payload))
    } catch {
      return undefined
    }
  }
  if (src.startsWith('base64:')) {
    const payload = src.slice(7).replace(/^\/\//, '')
    return Buffer.byteLength(payload, 'base64')
  }
  return undefined
}

/**
 * Validate one media/link source; returns a human-readable rejection reason or `undefined` when allowed.
 * @param {unknown} src - the source string.
 * @param {string} what - description for the drop reason.
 * @param {{ outboxReal?: string, maxInlineBytes: number }} options
 */
export async function checkReference(src, what, options) {
  if (typeof src !== 'string' || !src.trim()) return `${what} has no source`
  let url
  try {
    url = new URL(src)
  } catch {
    return `${what} source is not a URL`
  }
  if (url.protocol === 'file:') {
    let filePath
    try {
      filePath = fileURLToPath(url)
    } catch {
      return `${what} file URL is malformed`
    }
    if (!options.outboxReal) return `${what} file is outside the configured outbox`
    let real
    try {
      real = await fs.promises.realpath(filePath)
    } catch {
      return `${what} file does not exist`
    }
    if (!isInsideDirectory(options.outboxReal, real)) {
      return `${what} file is outside the configured outbox`
    }
    try {
      const stat = await fs.promises.stat(real)
      if (!stat.isFile()) return `${what} path is not a regular file`
    } catch {
      return `${what} file cannot be inspected`
    }
    return undefined
  }
  if (url.protocol === 'data:' || url.protocol === 'base64:') {
    const bytes = inlineByteLength(src)
    if (bytes === undefined) return `${what} inline source is malformed`
    if (bytes > options.maxInlineBytes) {
      return `${what} inline source is ${bytes} bytes, over the ${options.maxInlineBytes}-byte limit`
    }
    return undefined
  }
  return `${what} source uses disallowed scheme ${url.protocol}`
}

/**
 * Walk a Fragment and find the first disallowed media/link reference.
 * @param {unknown} content - `outgoing.content`.
 * @param {{ outboxReal?: string, maxInlineBytes: number }} options
 * @returns {Promise<string | undefined>} rejection reason or `undefined`.
 */
export async function findDisallowedReference(content, options) {
  const seen = new Set()
  async function walk(value) {
    if (value === null || value === undefined) return undefined
    if (typeof value === 'string') {
      // R8: a raw string content is pre-parsed as Markdown before it can reach the platform, so a
      // future caller passing Markdown source cannot bypass the guard.
      if (!value.trim()) return undefined
      let blocks
      try {
        blocks = fromMarkdown(value)
      } catch {
        return 'string content could not be inspected for media references'
      }
      return await walk(blocks)
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        const reason = await walk(item)
        if (reason) return reason
      }
      return undefined
    }
    if (typeof value !== 'object') return undefined
    if (seen.has(value)) return undefined
    seen.add(value)
    if (typeof value.type === 'string') {
      if (value.type === 'markdown') {
        const source = typeof value.attrs?.content === 'string' ? value.attrs.content : ''
        let blocks
        try {
          blocks = fromMarkdown(source)
        } catch {
          return 'markdown source could not be inspected for media references'
        }
        const reason = await walk(blocks)
        if (reason) return reason
      }
      if (value.type === 'img' || value.type === 'audio' || value.type === 'video' || value.type === 'file') {
        const reason = await checkReference(value.attrs?.src, `${value.type}`, options)
        if (reason) return reason
        if (value.type === 'video' && value.attrs?.poster !== undefined) {
          const posterReason = await checkReference(value.attrs.poster, 'video poster', options)
          if (posterReason) return posterReason
        }
      }
      if (value.type === 'a') {
        const reason = await checkReference(value.attrs?.href, 'link', options)
        if (reason) return reason
      }
      // R1: `<at>` / `<emoji>` labels are interpolated into Markdown by the post mode. Reject any
      // attribute outside the username / emoji-name allow-list here so raw HTML like
      // `<at name="[x](http://…)">` or `<emoji id="a![](http://…)">` can never publish a link/image.
      if (value.type === 'at') {
        for (const key of ['name', 'id']) {
          const attr = value.attrs?.[key]
          if (attr !== undefined && !isAllowedMentionLabel(attr)) {
            return `at ${key} attribute contains characters outside the mention allow-list`
          }
        }
      }
      if (value.type === 'emoji') {
        for (const key of ['id', 'name']) {
          const attr = value.attrs?.[key]
          if (attr !== undefined && !isAllowedEmojiName(attr)) {
            return `emoji ${key} attribute contains characters outside the emoji allow-list`
          }
        }
      }
    }
    if (Array.isArray(value.children)) {
      for (const child of value.children) {
        const reason = await walk(child)
        if (reason) return reason
      }
    }
    return undefined
  }
  return await walk(content)
}

/**
 * Create the `im/before-send` waterfall listener. It appends the current turn's evidence footer,
 * then runs the media guard and only sets `outgoing.drop`; it never throws.
 * @param {object} config - resolved router config (`outboxDir`, `maxInlineBytes`).
 * @param {{ evidence?: EvidenceStore, logger?: object, onOutgoing?: Function }} [options] - evidence store, logger and publication tracker.
 */
export function createSendGuard(config, options = {}) {
  const outboxDir = path.resolve(config.outboxDir)
  const { evidence, logger, onOutgoing } = options
  let outboxRealPromise
  const outboxReal = async () => {
    if (outboxRealPromise === undefined) {
      outboxRealPromise = fs.promises.realpath(outboxDir).catch(() => undefined)
    }
    return await outboxRealPromise
  }
  return async function guard(outgoing, next) {
    if (evidence) {
      try {
        appendEvidence(outgoing, evidence)
      } catch (error) {
        logger?.warn?.('[mattermost-router] could not append evidence: %s', error instanceof Error ? error.message : String(error))
      }
    }
    try {
      const real = await outboxReal()
      const reason = await findDisallowedReference(outgoing.content, {
        outboxReal: real,
        maxInlineBytes: config.maxInlineBytes,
      })
      if (reason) outgoing.drop = `mattermost media guard: ${reason}`
    } catch (error) {
      // Fail closed: an uninspectable publication must not reach the platform.
      outgoing.drop = `mattermost media guard failed to inspect the publication: ${error instanceof Error ? error.message : String(error)}`
    }
    await next()
    if (!outgoing.drop && typeof onOutgoing === 'function') {
      try {
        onOutgoing(outgoing)
      } catch (error) {
        logger?.warn?.('[mattermost-router] could not record outgoing publication: %s', error instanceof Error ? error.message : String(error))
      }
    }
  }
}

/**
 * Register the router and guard listeners.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {object} config - resolved router config.
 */
export function apply(ctx, config) {
  try {
    fs.mkdirSync(config.outboxDir, { recursive: true })
  } catch (error) {
    ctx.logger?.warn('[mattermost-router] cannot create outboxDir %s: %s', config.outboxDir, error instanceof Error ? error.message : String(error))
  }
  const evidence = new EvidenceStore()
  const typing = new TypingIndicators(ctx)
  const progress = new StatusReactions(ctx)
  const fallback = new ReplyFallback(ctx)
  const evidenceTurns = new Map()
  const onOutgoing = (outgoing) => fallback.noteOutgoing(outgoing)
  ctx.on('im/message', createMessageHandler(config, ctx.im))
  ctx.on('tools/result', (exec, result) => evidence.addToolResult(exec, result))
  ctx.on('im/activity', (activity, change) => {
    if (activity?.session?.owner !== 'mattermost-router') return
    const sessionId = activity.session.sessionId
    if (change === 'start') {
      evidenceTurns.set(sessionId, evidence.begin(sessionId))
      typing.start(activity)
      progress.start(activity)
      if (config.replyFallback !== false) fallback.start(activity)
    } else if (change === 'end') {
      const evidenceTurn = evidenceTurns.get(sessionId)
      evidenceTurns.delete(sessionId)
      typing.stop(sessionId)
      progress.end(activity)
      const fallbackDone = config.replyFallback === false
        ? Promise.resolve()
        : Promise.resolve(fallback.end(activity)).catch((error) => {
          ctx.logger?.warn?.('[mattermost-router] reply fallback failed: %s', error instanceof Error ? error.message : String(error))
        })
      fallbackDone.finally(() => evidence.end(sessionId, evidenceTurn))
    } else {
      progress.update(activity)
    }
  })
  ctx.on('im/before-send', createSendGuard(config, { evidence, logger: ctx.logger, onOutgoing }))
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      typing.dispose()
      progress.dispose()
      fallback.dispose()
      evidence.dispose()
      evidenceTurns.clear()
    }, 'mattermost-router: typing and evidence cleanup')
  }
}
