/**
 * Mattermost "is typing…" indicator driven by hosted-session turn activity.
 *
 * Mattermost's typing event is ephemeral (the client clears it after a few seconds), so while a turn
 * runs the indicator is refreshed every two seconds.  The indicator is best-effort: a missing bot,
 * lost permission, or failed request must never affect the answer.
 */

import { mattermostActivityTarget } from './activity-target.js'

/** Mattermost clears a typing event after a few seconds; refresh comfortably inside that window. */
export const TYPING_REFRESH_MS = 2_000
/** Safety cap so a lost turn-end event cannot leave a timer refreshing forever. */
export const TYPING_MAX_MS = 15 * 60_000

/**
 * Owns one typing timer per hosted session and talks to the adapter mounted for that chat.
 */
export class TypingIndicators {
  /**
   * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context with `ctx.im`.
   * @param {{ refreshMs?: number, maxMs?: number }} [options]
   */
  constructor(ctx, { refreshMs = TYPING_REFRESH_MS, maxMs = TYPING_MAX_MS } = {}) {
    this.ctx = ctx
    this.refreshMs = refreshMs
    this.maxMs = maxMs
    /** @type {Map<string, { timer: ReturnType<typeof setInterval>, deadline: number }>} */
    this.timers = new Map()
    this.disposed = false
  }

  /**
   * Start (or restart) the indicator for one running turn.
   * @param {{ session?: { sessionId?: string }, trigger?: object }} activity - `im/activity` snapshot.
   */
  start(activity) {
    if (this.disposed) return
    const target = mattermostActivityTarget(activity)
    if (!target) return
    const { sessionId, chatKey, channelId, parentId } = target
    let bot
    try {
      bot = this.ctx.im?.bot?.(chatKey)
    } catch {
      return
    }
    if (!bot || typeof bot.sendTyping !== 'function') return

    this.stop(sessionId)
    const deadline = Date.now() + this.maxMs
    const tick = () => {
      if (this.disposed || Date.now() > deadline) {
        this.stop(sessionId)
        return
      }
      Promise.resolve(bot.sendTyping({ channelId, parentId })).catch(() => {})
    }
    tick()
    const timer = setInterval(tick, this.refreshMs)
    timer.unref?.()
    this.timers.set(sessionId, { timer, deadline })
  }

  /** Stop the indicator for one session. */
  stop(sessionId) {
    const record = this.timers.get(sessionId)
    if (!record) return
    clearInterval(record.timer)
    this.timers.delete(sessionId)
  }

  /** Stop every indicator (plugin disposal). */
  dispose() {
    this.disposed = true
    for (const sessionId of [...this.timers.keys()]) this.stop(sessionId)
  }
}
