/**
 * Per-turn status reaction on the question post.
 *
 * While a turn runs the bot adds one emoji reaction (⏳) to the triggering post and removes it when
 * the turn ends.  Reactions leave no deleted-post tombstone in the channel, which a temporary
 * progress message would (Mattermost keeps a "(message deleted)" line for deleted posts).  The
 * native typing indicator and the typewriter reveal on the final answer are independent of this.
 */

import { mattermostActivityTarget } from './activity-target.js'

/** The triggering post id of an activity snapshot; `ImMessage.key` ends in the platform post id. */
function triggerPostId(activity) {
  const key = activity?.trigger?.key
  if (typeof key !== 'string') return ''
  return key.slice(key.lastIndexOf('|') + 1)
}

/**
 * Owns one status reaction per hosted session.
 */
export class StatusReactions {
  /**
   * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context with `ctx.im`.
   */
  constructor(ctx) {
    this.ctx = ctx
    /** @type {Map<string, { bot: object, postId: string }>} */
    this.active = new Map()
    this.disposed = false
  }

  /** Add the status reaction to the question post when a turn starts. */
  start(activity) {
    if (this.disposed) return
    const target = mattermostActivityTarget(activity)
    const postId = triggerPostId(activity)
    if (!target || !postId) return
    let bot
    try {
      bot = this.ctx.im?.bot?.(target.chatKey)
    } catch {
      return
    }
    if (!bot || typeof bot.addStatusReaction !== 'function'
      || typeof bot.removeStatusReaction !== 'function') return
    this.stop(activity.session.sessionId)
    this.active.set(activity.session.sessionId, { bot, postId })
    Promise.resolve(bot.addStatusReaction(postId)).catch(() => {})
  }

  /** Reaction state does not change mid-turn; kept for the activity-hook shape. */
  update() {}

  /** Remove the status reaction when the turn ends. */
  end(activity) {
    this.stop(activity?.session?.sessionId)
  }

  /** Remove the status reaction for one session, if any. */
  stop(sessionId) {
    const record = this.active.get(sessionId)
    if (!record) return
    this.active.delete(sessionId)
    Promise.resolve(record.bot.removeStatusReaction(record.postId)).catch(() => {})
  }

  /** Remove every status reaction (plugin disposal). */
  dispose() {
    this.disposed = true
    for (const sessionId of [...this.active.keys()]) this.stop(sessionId)
  }
}
