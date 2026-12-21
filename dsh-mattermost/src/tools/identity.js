/**
 * Per-turn trigger identity tracker for business tools.
 *
 * The router prefixes each IM delivery with
 *   `<im-trigger v="1" user="<Mattermost user id>" seq="<seq>" />`
 * and the IM formatter puts that header at the start of the first text block.  The tracker listens to
 * `agent/inbox/claimed` globally and records which Mattermost user owns the currently claimed turn of
 * each hosted session.  Write tools must use this tracker (never `im.sessions.trigger`, which is
 * overwritten when a later delivery is admitted) and must require an exact hosted session (no
 * sub-agent inheritance).  See docs/dsh-tool-migration.md §5.
 */

/** Prefix header emitted by the Mattermost router.  Anchored: text inside the user's message cannot match. */
export const TRIGGER_HEADER_RE = /^<im-trigger v="1" user="([A-Za-z0-9_-]{1,96})" seq="(\d+)" \/>/

/**
 * Parse the trigger header of a claimed IM user message.
 * @param {object | undefined} message - claimed UserMessage.
 * @returns {{ userId: string, seq: number } | undefined}
 */
export function parseTriggerHeader(message) {
  if (!message || message.source?.kind !== 'im') return undefined
  const content = Array.isArray(message.content) ? message.content : []
  const firstText = content.find(block => block && block.type === 'text' && typeof block.text === 'string')
  if (!firstText) return undefined
  const match = TRIGGER_HEADER_RE.exec(firstText.text)
  if (!match) return undefined
  return { userId: match[1], seq: Number(match[2]) }
}

/**
 * Whether `userId` is in the configured write-user allow-list.
 * An empty/missing list denies everyone (fail closed).
 * @param {unknown} userId
 * @param {unknown} writeUsers
 * @returns {boolean}
 */
export function isWriteUserAuthorized(userId, writeUsers) {
  if (typeof userId !== 'string' || !userId) return false
  if (!Array.isArray(writeUsers)) return false
  return writeUsers.some(entry => typeof entry === 'string' && entry.trim() === userId)
}

/**
 * Track the current turn's trigger user for every hosted IM session.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context with `im` and `on`.
 * @returns {{
 *   active: Map<string, { userId: string, turn: number, messageId?: string, seq?: number, claimedAt: number, ambiguous?: boolean }>,
 *   resolveActor: (exec?: object) => ({ userId: string, sessionId: string, chatKey?: string, turn: number, messageId?: string, seq?: number } | undefined),
 *   dispose: () => void,
 * }}
 */
export function createIdentityTracker(ctx) {
  const im = ctx.im
  const active = new Map()

  const onClaimed = ({ agent, message, turn }) => {
    const sessionId = agent?.session?.id
    if (typeof sessionId !== 'string' || !Number.isInteger(turn)) return
    if (message?.source?.kind !== 'im') return
    // Only exact hosted sessions are tracked; a sub-agent session (get() === undefined) is never tracked.
    if (typeof im?.sessions?.get !== 'function' || im.sessions.get(sessionId) === undefined) return
    const header = parseTriggerHeader(message)
    if (!header) return
    const existing = active.get(sessionId)
    if (existing && existing.turn === turn) {
      // L2 fail-closed: two different users claimed into the same turn (e.g. delivery=steer merging
      // a later message into a running turn, or a malformed/duplicate claim).  Mark the turn
      // ambiguous and deny all write tools until it ends; never let the second user's claim silently
      // replace the first user's authorization.
      if (existing.ambiguous || existing.userId !== header.userId) {
        active.set(sessionId, {
          ...existing,
          ambiguous: true,
          claimedAt: Date.now(),
        })
        return
      }
      active.set(sessionId, {
        ...existing,
        messageId: message.id,
        seq: header.seq,
        claimedAt: Date.now(),
      })
      return
    }
    active.set(sessionId, {
      userId: header.userId,
      turn,
      messageId: message.id,
      seq: header.seq,
      claimedAt: Date.now(),
      ambiguous: false,
    })
  }

  const onSessionEvent = (session, event) => {
    const sessionId = session?.id
    if (typeof sessionId !== 'string') return
    const entry = active.get(sessionId)
    if (!entry) return
    if (event?.type === 'turn/end' && event.data?.turn === entry.turn) active.delete(sessionId)
  }

  const onDisposed = ({ agent } = {}) => {
    const sessionId = agent?.session?.id
    if (typeof sessionId === 'string') active.delete(sessionId)
  }

  if (typeof ctx.on === 'function') {
    ctx.on('agent/inbox/claimed', onClaimed, { global: true })
    ctx.on('session/event', onSessionEvent)
    ctx.on('agent/disposed', onDisposed)
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => active.clear(), 'mattermost-identity: active triggers')
  }

  return {
    active,
    resolveActor(exec) {
      const sessionId = exec?.agent?.session?.id
      if (typeof sessionId !== 'string' || !sessionId) return undefined
      // Exact hosted-session lookup; never use sessions.of() here (sub-agents can inherit a parent record).
      const record = im?.sessions?.get?.(sessionId)
      if (record === undefined || record === null) return undefined
      if (record.sessionId !== undefined && record.sessionId !== sessionId) return undefined
      const entry = active.get(sessionId)
      if (!entry || entry.ambiguous) return undefined
      const home = Array.isArray(record.bindings) ? record.bindings.find(binding => binding?.home) : undefined
      const chatKey = home?.chat ?? record.bindings?.[0]?.chat
      return { userId: entry.userId, sessionId, ...(chatKey ? { chatKey } : {}), turn: entry.turn, ...(entry.messageId ? { messageId: entry.messageId } : {}), ...(entry.seq !== undefined ? { seq: entry.seq } : {}) }
    },
    dispose() {
      active.clear()
    },
  }
}
