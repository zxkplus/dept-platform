/**
 * Mattermost inbound decoding: `posted` event / `GET /api/v4/posts/{id}` -> `InboundMessage`.
 *
 * Design decisions (design §4.3):
 * - `threadRoot = post.root_id || post.id`; **every** post gets `thread = { id: threadRoot, root: threadRoot }`,
 *   including a top-level post (the PoC starts a thread for every top-level @ mention).
 * - Mentions are recognized from the message text (`@username`, not a server-side mention list); `@all` /
 *   `@channel` never set `mentions.all`.
 * - Only the triggering post's own `file_ids` become inbound media; no channel/thread history is collected.
 * - Ignored: the bot's own posts, posts with `props.from_bot === 'true'`, and system posts (`post.type` non-empty).
 * - The referrer records the thread root so a later publication can reply into the same thread.
 */

import { h, normalize } from '@deepseek-ai/satori-element'
import { makeReferrer } from './referrer.js'

/** Escape one username for the mention pattern (same shape as the existing Super-agent bot). */
export function mentionPattern(username) {
  return new RegExp(`(?<![A-Za-z0-9_-])@${String(username).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_-])`, 'i')
}

/** Whether a message text addresses `@username`. */
export function mentionsUser(message, username) {
  if (!username) return false
  return mentionPattern(username).test(String(message ?? ''))
}

/** The thread root of one post: its `root_id` when it is a thread reply, else the post itself. */
export function threadRootOf(post) {
  return post.root_id || post.id
}

/**
 * Why a post must not enter the intake, or `undefined` when it may.
 * @param {object} post - Mattermost post.
 * @param {string} selfId - the bot's own user id.
 * @returns {string | undefined} a short reason for diagnostics.
 */
export function ignoreReason(post, selfId) {
  if (!post || typeof post !== 'object') return 'malformed'
  if (typeof post.id !== 'string' || !post.id) return 'missing-post-id'
  if (typeof post.channel_id !== 'string' || !post.channel_id) return 'missing-channel-id'
  if (typeof post.user_id !== 'string' || !post.user_id) return 'missing-user-id'
  if (selfId && post.user_id === selfId) return 'self'
  const props = post.props && typeof post.props === 'object' ? post.props : {}
  if (props.from_bot === true || String(props.from_bot ?? '').toLowerCase() === 'true') return 'from-bot'
  if (typeof post.type === 'string' && post.type.length > 0) return 'system-post'
  return undefined
}

/** Element for one attachment, from its Mattermost file info. */
export function attachmentElement(info, src, fallbackNameValue = 'file') {
  const name = typeof info?.name === 'string' && info.name ? info.name : fallbackNameValue
  const mime = typeof info?.mime_type === 'string' ? info.mime_type : ''
  if (mime.startsWith('image/')) return h('img', { src, alt: name })
  if (mime.startsWith('audio/')) return h('audio', { src, name })
  if (mime.startsWith('video/')) return h('video', { src, name })
  const attrs = { src, name }
  if (Number.isFinite(info?.size)) attrs.size = info.size
  return h('file', attrs)
}

/**
 * Decode one Mattermost post into an `InboundMessage`.
 *
 * @param {object} post - Mattermost post (`id`, `channel_id`, `user_id`, `message`, `root_id`, `file_ids`, ...).
 * @param {object} options
 * @param {string} options.selfId - bot user id.
 * @param {string} options.username - bot username for mention recognition.
 * @param {string} options.serverUrl - instance root.
 * @param {(fileId: string) => Promise<object | undefined>} options.fileInfo - cached `GET /files/{id}/info`.
 * @param {(postId: string, fileId: string) => string} options.resourceUrl - internal `satori:` URL builder.
 * @param {string} [options.channelType] - Mattermost `data.channel_type` (`D` = direct, else group).
 * @param {string} [options.channelName] - channel display name, when known.
 * @param {string} [options.senderName] - sender username, when known.
 * @param {number} [options.now] - clock fallback.
 * @returns {Promise<import('@deepseek-ai/cordis-plugin-im-core').InboundMessage>}
 */
export async function decodePost(post, options) {
  const {
    selfId, username, serverUrl, fileInfo, resourceUrl,
    channelType, channelName, senderName, now = Date.now,
  } = options
  const threadRoot = threadRootOf(post)
  const isDirect = channelType === 'D'
  const chat = {
    id: post.channel_id,
    type: isDirect ? 'direct' : 'group',
    ...channelName ? { name: channelName } : {},
  }
  const contentChildren = []
  if (typeof post.message === 'string' && post.message.length > 0) {
    contentChildren.push(h.text(post.message))
  }
  const fileIds = Array.isArray(post.file_ids) ? post.file_ids.filter(id => typeof id === 'string' && id) : []
  for (const fileId of fileIds) {
    let info
    try {
      info = await fileInfo(fileId)
    } catch {
      info = undefined
    }
    if (info && typeof info.channel_id === 'string' && info.channel_id !== post.channel_id) {
      // A file belonging to another channel is never exposed as an attachment of this post.
      continue
    }
    const src = resourceUrl(post.id, fileId)
    contentChildren.push(attachmentElement(info, src, 'file'))
  }
  const content = normalize(contentChildren.length > 0 ? contentChildren : h('raw', { platform: 'mattermost', type: 'empty' }, '[空消息]'))
  const mentioned = isDirect || mentionsUser(post.message, username)
  const sender = { id: post.user_id, ...senderName ? { name: senderName } : {} }
  const time = Number.isFinite(post.create_at) ? post.create_at : now()
  const referrer = makeReferrer({
    serverUrl,
    channelId: post.channel_id,
    postId: post.id,
    threadRootId: threadRoot,
  })
  return {
    id: post.id,
    chat,
    thread: { id: threadRoot, root: threadRoot },
    sender,
    content,
    mentions: { self: mentioned, all: false, users: [] },
    time,
    referrer,
    raw: post,
  }
}

export default { mentionPattern, mentionsUser, threadRootOf, ignoreReason, attachmentElement, decodePost }
