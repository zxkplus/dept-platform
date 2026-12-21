/**
 * The Mattermost reply context stored in `im_messages.referrer` and handed back as `Target.referrer`.
 *
 * It records enough to place a later publication into the same thread even when `Target.thread` is not set:
 * the channel, the post the message came from and its thread root (`post.root_id || post.id`). The adapter
 * only trusts a referrer that names its own server URL and the target chat; the IM host never inspects it.
 */

import { PlatformError } from '@deepseek-ai/cordis-plugin-im-core'

/** Build the referrer of one inbound post. */
export function makeReferrer({ serverUrl, channelId, postId, threadRootId }) {
  return { v: 1, serverUrl, channelId, postId, threadRootId }
}

/** Normalize a server URL for comparison (trailing slashes removed). */
export function normalizeServerUrl(value) {
  return String(value ?? '').trim().replace(/\/+$/, '')
}

/** Whether a value is a structurally valid Mattermost referrer. */
export function isMattermostReferrer(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  return value.v === 1
    && typeof value.serverUrl === 'string' && value.serverUrl.length > 0
    && typeof value.channelId === 'string' && value.channelId.length > 0
    && typeof value.postId === 'string' && value.postId.length > 0
    && typeof value.threadRootId === 'string' && value.threadRootId.length > 0
}

/**
 * Narrow `Target.referrer` to a Mattermost referrer of this adapter and chat.
 *
 * @param {unknown} value - `target.referrer`.
 * @param {string} serverUrl - this adapter's server URL.
 * @param {string} channelId - the target chat id.
 * @returns the referrer when it belongs to this server and channel, else `undefined`.
 */
export function readReferrer(value, serverUrl, channelId) {
  if (!isMattermostReferrer(value)) return undefined
  if (normalizeServerUrl(value.serverUrl) !== normalizeServerUrl(serverUrl)) return undefined
  if (value.channelId !== channelId) return undefined
  return value
}

/**
 * Resolve the Mattermost `root_id` (thread root) of a publication.
 *
 * Order (design §4.3):
 * 1. explicit `target.thread` string (the DSH binding thread);
 * 2. a matching `Target.referrer` (same server + chat) -> `threadRootId`;
 * 3. `ctx.quote` fallback when nothing else names a thread.
 *
 * A `target.thread === true` request with no usable thread is invalid rather than silently posting to the
 * chat timeline.
 *
 * @param {{ id: string, config: { serverUrl: string } }} bot - the adapter.
 * @param {{ chat: { id: string }, thread?: string | true, referrer?: unknown }} target - send target.
 * @param {{ quote?: string }} ctx - send context.
 * @returns {string | undefined} the thread root id, or `undefined` for the chat timeline.
 * @throws {PlatformError} `invalid` when a thread was demanded but cannot be resolved.
 */
export function resolveRootId(bot, target, ctx) {
  const serverUrl = normalizeServerUrl(bot.config.serverUrl)
  const channelId = target.chat.id
  let rootId
  if (typeof target.thread === 'string') {
    const explicit = target.thread.trim()
    if (!explicit) {
      throw new PlatformError('invalid', `${bot.id}: thread id must not be empty`, { published: 'no' })
    }
    rootId = explicit
  }
  const referrer = readReferrer(target.referrer, serverUrl, channelId)
  if (rootId === undefined && referrer) rootId = referrer.threadRootId
  if (rootId === undefined && typeof ctx.quote === 'string' && ctx.quote.trim()) {
    rootId = ctx.quote.trim()
  }
  if (target.thread === true && rootId === undefined) {
    throw new PlatformError('invalid', `${bot.id}: thread: true was requested but no thread could be resolved`, { published: 'no' })
  }
  return rootId
}

export default { makeReferrer, normalizeServerUrl, isMattermostReferrer, readReferrer, resolveRootId }
