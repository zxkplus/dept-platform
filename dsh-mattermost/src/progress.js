/**
 * Temporary, editable Mattermost progress message while a hosted turn runs.
 *
 * This is deliberately separate from the final answer: the model still publishes the answer through
 * `im_reply` / `im_send`, while this message only shows that the agent is working and which tool or
 * visible text segment is current.  It is deleted when the turn ends; a failed delete falls back to
 * a short completion notice so a stale "正在输入…" cannot remain silently.
 */

import { mattermostActivityTarget } from './activity-target.js'

/** Update cadence for the visible progress message. */
export const PROGRESS_REFRESH_MS = 500
/** Safety cap for a lost turn-end event. */
export const PROGRESS_MAX_MS = 15 * 60_000
/** Maximum streamed visible text kept in the temporary message. */
export const PROGRESS_TEXT_LIMIT = 1_200

const TOOL_STAGES = [
  [/^kb_search$/, '正在检索部门知识库'],
  [/^kb_read$/, '正在阅读知识库文章'],
  [/^search_code$/, '正在搜索代码'],
  [/^read_code$/, '正在读取代码'],
  [/^list_code_files$/, '正在查看代码文件'],
  [/^repo_info$/, '正在查看代码仓库'],
  [/^deploy1_/, '正在查询 deploy_1 设备'],
  [/^execute_python$/, '正在运行代码'],
  [/^read_attachment$/, '正在读取附件'],
  [/^im_/, '正在查看对话'],
]

/** Human-readable stage for one tool call; unknown tools get a neutral label. */
function toolStage(name) {
  if (typeof name !== 'string' || !name) return '正在调用工具'
  for (const [pattern, label] of TOOL_STAGES) {
    if (pattern.test(name)) return label
  }
  return '正在调用工具'
}

/**
 * Keep only visible assistant text, not `reasoning` segments.  The temporary message bypasses the
 * media guard that protects final answers, so links, URL autolinks, HTML-ish tags and mentions are
 * neutralized here.
 */
function visibleText(segments, limit) {
  const parts = Array.isArray(segments)
    ? segments.filter((segment) => segment?.kind === 'text' && typeof segment.text === 'string').map((segment) => segment.text)
    : []
  let text = parts.join('')
  if (!text) return ''
  text = text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<https?:\/\/[^>]*>/g, '')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/<[^>\n]+>/g, '')
    .replace(/@/g, '＠')
  return text.slice(-limit)
}

/**
 * Render one progress snapshot.
 * @param {object} activity - `im/activity` snapshot.
 * @param {number} frame - animation frame (dots phase).
 * @param {number} [textLimit]
 */
export function renderProgress(activity, frame = 0, textLimit = PROGRESS_TEXT_LIMIT) {
  const segments = Array.isArray(activity?.segments) ? activity.segments : []
  const text = visibleText(segments, textLimit)
  const running = [...segments].reverse().find((segment) => segment?.kind === 'tool' && segment.status === 'running')
  const last = [...segments].reverse().find((segment) => segment?.kind === 'tool')
  const stage = running
    ? toolStage(running.name)
    : last?.status === 'error'
      ? '工具返回错误，正在整理结果'
      : text
        ? '正在生成回答'
        : '正在整理回答'
  const dots = '.'.repeat(Math.max(0, frame % 4))
  const cursor = '▍'
  if (text) {
    return `✍️ super-agent 正在输入…\n\n${stage}${dots}\n\n${text}${cursor}`
  }
  return `⏳ super-agent 正在输入…\n\n${stage}${dots}${cursor}`
}

/**
 * Owns one temporary progress post per hosted session.
 */
export class ProgressMessages {
  /**
   * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context with `ctx.im`.
   * @param {{ refreshMs?: number, maxMs?: number, textLimit?: number }} [options]
   */
  constructor(ctx, {
    refreshMs = PROGRESS_REFRESH_MS,
    maxMs = PROGRESS_MAX_MS,
    textLimit = PROGRESS_TEXT_LIMIT,
  } = {}) {
    this.ctx = ctx
    this.refreshMs = refreshMs
    this.maxMs = maxMs
    this.textLimit = textLimit
    /** @type {Map<string, object>} */
    this.records = new Map()
    this.disposed = false
  }

  /**
   * Start the progress post for one turn.
   * @param {object} activity - `im/activity` start snapshot.
   */
  start(activity) {
    if (this.disposed) return
    const target = mattermostActivityTarget(activity)
    if (!target) return
    let bot
    try {
      bot = this.ctx.im?.bot?.(target.chatKey)
    } catch {
      return
    }
    if (!bot || typeof bot.createProgressMessage !== 'function'
      || typeof bot.patchProgressMessage !== 'function'
      || typeof bot.deleteProgressMessage !== 'function') return

    const previous = this.records.get(target.sessionId)
    if (previous) this.close(previous)

    const initial = renderProgress(activity, 0, this.textLimit)
    const record = {
      ...target,
      bot,
      latest: activity,
      startedAt: Date.now(),
      deadline: Date.now() + this.maxMs,
      postId: undefined,
      timer: undefined,
      text: initial,
      chain: Promise.resolve(),
      failed: false,
      closed: false,
      ready: undefined,
    }
    record.ready = this.create(record, initial)
    const timer = setInterval(() => this.tick(record), this.refreshMs)
    timer.unref?.()
    record.timer = timer
    this.records.set(target.sessionId, record)
  }

  /** Apply the latest activity snapshot; the timer picks it up on the next tick. */
  update(activity) {
    const record = this.records.get(activity?.session?.sessionId)
    if (record) record.latest = activity
  }

  /** Remove the progress post when the turn ends. */
  end(activity) {
    const record = this.records.get(activity?.session?.sessionId)
    if (!record) return
    record.latest = activity
    this.close(record)
  }

  /** Best-effort disposal of every open progress post. */
  dispose() {
    this.disposed = true
    for (const record of [...this.records.values()]) this.close(record)
  }

  async create(record, initial) {
    try {
      const postId = await record.bot.createProgressMessage({
        channelId: record.channelId,
        parentId: record.parentId,
        message: initial,
      })
      if (!postId) {
        record.failed = true
        return
      }
      record.postId = postId
      record.text = initial
      this.tick(record)
    } catch {
      record.failed = true
    }
  }

  tick(record) {
    if (this.disposed || record.failed || record.closed || !record.postId) return
    if (Date.now() > record.deadline) {
      this.close(record)
      return
    }
    const frame = Math.floor((Date.now() - record.startedAt) / this.refreshMs)
    const text = renderProgress(record.latest, frame, this.textLimit)
    if (text === record.text) return
    record.chain = record.chain.then(async () => {
      if (record.failed || record.closed || !record.postId) return
      const ok = await record.bot.patchProgressMessage(record.postId, text)
      if (ok) record.text = text
    }).catch(() => {})
  }

  close(record) {
    if (!record || record.closed) return
    record.closed = true
    if (record.timer) {
      clearInterval(record.timer)
      record.timer = undefined
    }
    if (this.records.get(record.sessionId) === record) this.records.delete(record.sessionId)
    void this.finish(record)
  }

  async finish(record) {
    await record.ready
    if (!record.postId) return
    const deleted = await record.bot.deleteProgressMessage(record.postId)
    if (!deleted) {
      await record.bot.patchProgressMessage(record.postId, '✅ super-agent 已整理完成。')
    }
  }
}
