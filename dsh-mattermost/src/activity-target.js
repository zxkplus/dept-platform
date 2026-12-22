/**
 * Resolve the Mattermost location for an `im/activity` snapshot.
 *
 * Stored `ImMessage` has no platform `id`; its key ends in the platform post id.  A top-level post is
 * typed and announced in the channel; only a message that already lives in a thread is scoped to that
 * thread.
 */

const MATTERMOST_PREFIX = 'mattermost:'

/**
 * @param {{ session?: { sessionId?: string }, trigger?: object }} activity
 * @returns {{ sessionId: string, chatKey: string, channelId: string, parentId?: string } | undefined}
 */
export function mattermostActivityTarget(activity) {
  const sessionId = activity?.session?.sessionId
  const trigger = activity?.trigger
  if (typeof sessionId !== 'string' || !sessionId || !trigger?.chat) return undefined
  const chatKey = trigger.chat.key
  if (typeof chatKey !== 'string' || !chatKey.startsWith(MATTERMOST_PREFIX)) return undefined
  const channelId = trigger.chat.ref?.id
  if (typeof channelId !== 'string' || !channelId) return undefined

  const postId = typeof trigger.key === 'string'
    ? trigger.key.slice(trigger.key.lastIndexOf('|') + 1)
    : ''
  const parentId = trigger.thread?.root && postId && postId !== trigger.thread.root
    ? trigger.thread.root
    : undefined

  return { sessionId, chatKey, channelId, ...(parentId ? { parentId } : {}) }
}
