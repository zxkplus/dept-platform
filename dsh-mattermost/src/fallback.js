/**
 * Last-resort publication when a hosted turn finishes without calling a publishing tool.
 *
 * Sessions in this deployment use `output: 'none'`, so only `im_reply` / `im_send` /
 * `im_send_file` reach Mattermost.  A model can still end its turn with the final answer as plain
 * assistant text (observed with a Qwen route); the turn completes and the user sees nothing.
 * This class watches `im/activity`: if a completed turn had no outgoing publication, it sends the
 * final assistant text back to the triggering thread through the same IM send funnel, so the
 * evidence footer and media guard still apply.
 */

import { markdown } from '@deepseek-ai/cordis-plugin-im-markdown'

/**
 * Return the final assistant text of a completed activity: text segments after the last tool
 * segment, ignoring reasoning.  Intermediate text before a tool call is never used.
 * @param {object} activity
 * @returns {string}
 */
export function finalAssistantText(activity) {
  const segments = Array.isArray(activity?.segments) ? activity.segments : []
  const texts = []
  for (let index = segments.length - 1; index >= 0; index -= 1) {
    const segment = segments[index]
    if (!segment || typeof segment !== 'object') continue
    if (segment.kind === 'tool') break
    if (segment.kind === 'text' && typeof segment.text === 'string' && segment.text.trim()) {
      texts.unshift(segment.text.trim())
    }
  }
  return texts.join('\n\n').trim()
}

/**
 * Per-session fallback state.
 */
export class ReplyFallback {
  /**
   * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context with `ctx.im`.
   * @param {{ send?: Function }} [options] - test seam for `ctx.im.send`.
   */
  constructor(ctx, options = {}) {
    this.ctx = ctx
    this.send = options.send ?? ((chatKey, content, sendOptions) => this.ctx.im.send(chatKey, content, sendOptions))
    this.active = new Map()
    this.disposed = false
  }

  /** Begin one turn; a newer turn replaces any unsettled record of the same session. */
  start(activity) {
    if (this.disposed) return
    const sessionId = activity?.session?.sessionId
    if (!sessionId) return
    this.active.set(sessionId, {
      turn: activity.turn,
      replied: false,
      finalized: false,
    })
  }

  /**
   * Record an outgoing publication for the current turn.  Called from `im/before-send` only when
   * the waterfall did not drop the publication.
   * @param {object} outgoing - `ImOutgoing`.
   */
  noteOutgoing(outgoing) {
    const sessionId = outgoing?.options?.session
    if (!sessionId) return
    const record = this.active.get(sessionId)
    if (record && !record.finalized) record.replied = true
  }

  /**
   * Finish one turn.  When the turn completed with no outgoing publication, publish the trailing
   * assistant text (or do nothing when there is no text or no trigger).
   * @param {object} activity - final `ImActivity` snapshot.
   * @returns {Promise<void>}
   */
  async end(activity) {
    const sessionId = activity?.session?.sessionId
    if (!sessionId) return
    const record = this.active.get(sessionId)
    if (!record || record.turn !== activity.turn || record.finalized) return
    record.finalized = true

    const output = activity.session?.output
    if (activity.status !== 'done' || record.replied || (output !== undefined && output !== 'none')) {
      this.active.delete(sessionId)
      return
    }
    const text = finalAssistantText(activity)
    if (!text) {
      this.active.delete(sessionId)
      return
    }
    const triggerKey = activity.trigger?.key
    const homeBinding = (activity.session?.bindings ?? []).find((binding) => binding.home === true)
      ?? activity.session?.bindings?.[0]
    const chatKey = homeBinding?.chat ?? activity.trigger?.chat?.key
    if (!chatKey) {
      this.active.delete(sessionId)
      return
    }
    const sendOptions = { session: sessionId }
    if (typeof triggerKey === 'string' && triggerKey) sendOptions.quote = triggerKey
    else if (typeof homeBinding?.thread === 'string' && homeBinding.thread) sendOptions.thread = homeBinding.thread
    else {
      this.active.delete(sessionId)
      return
    }

    try {
      const result = await this.send(chatKey, markdown(text), sendOptions)
      if (result?.status && result.status !== 'confirmed' && result.status !== 'partial') {
        this.ctx.logger?.warn?.('[mattermost-router] reply fallback did not publish: %s', result.error ?? result.status)
      }
    } catch (error) {
      this.ctx.logger?.warn?.('[mattermost-router] reply fallback failed: %s', error instanceof Error ? error.message : String(error))
    } finally {
      if (this.active.get(sessionId) === record) this.active.delete(sessionId)
    }
  }

  /** Drop all unsettled fallback state at plugin disposal. */
  dispose() {
    this.disposed = true
    this.active.clear()
  }
}
